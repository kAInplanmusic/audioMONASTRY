#!/usr/bin/env python3
"""Funktionstest aller KI-Rollen auf gemieteten Vast-Pods, in zwei verschiedenen Durchgaengen (Betreiber 2026-12-26).

Unterschied zu `scripts/vast-http-fleet-qa.py`: kein Alles-oder-nichts. Jede Rolle wird geprueft, sobald sie bereit ist, und danach
sofort geloescht. Eine kaputte Rolle verhindert keinen Befund der anderen; ihr Container-Log wird bereinigt gesichert.

  Durchgang A  direkt am Pod (`/infer`, `/visual/*`), jedes Modell der Rolle
  Durchgang B  ueber die App (`/api/...`), andere Eingaben, dieselben Wege wie die Oberflaeche

Mietdauer: `--hard-minutes` ab Mietbeginn, danach wird abgebrochen und alles geloescht. Die App bekommt nie einen Vast-Schluessel.
Ausgabe: `report.json`, bereinigte Logs und Hoerproben (MP3) im Ausgabeverzeichnis.
"""
import argparse
import base64
import importlib.util
import io
import ipaddress
import json
import math
import os
import re
import secrets
import signal
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
APP_URL = 'http://127.0.0.1:8080'
CLEANUP_RESERVE_SECONDS = 90
SR = 44100
#: Feste lokale Ports je Rolle: iptables leitet `host:fest` auf den erst nach dem Start bekannten Vast-Port um,
#: damit die App genau einmal startet und TLS trotzdem gegen die echte Host-IP geprueft wird.
FIXED_PORTS = {'brain': 44301, 'ears': 44302, 'voice': 44303, 'music': 44304,
               'studio': 44305, 'audio-brain': 44306, 'song': 44307, 'vis': 44308}


def load_vast():
    spec = importlib.util.spec_from_file_location('fft_vast', ROOT / 'scripts/vast-pods.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# --- Hilfen -------------------------------------------------------------------------------------------------------------
def redact(text, secrets_=()):
    """Logs/Fehlertexte ohne Token, signierte Links und lange Base64-Bloecke."""
    for value in secrets_:
        if value and len(value) >= 8:
            text = text.replace(value, '<redacted>')
    text = re.sub(r'(https?://[^\s"\'?]+)\?[^\s"\']+', r'\1?<redacted>', text)
    text = re.sub(r'\b(gh[pousr]_|github_pat_|hf_)[A-Za-z0-9_]{8,}', '<redacted>', text)
    text = re.sub(r'(?i)(authorization|token|password|secret|api[_-]?key)(["\']?\s*[:=]\s*["\']?)(bearer\s+)?[^\s"\',}]{8,}', r'\1\2<redacted>', text)
    return re.sub(r'[A-Za-z0-9+/=_-]{120,}', '<blob>', text)


def fixture(bpm, seconds, channels=2, key=0):
    """Kleine Mischung mit Kick, Hat, Bass, Akkord und Melodie: Taktraster und Tonhoehen sind bekannt."""
    import numpy as np
    n = int(SR * seconds)
    t = np.arange(n) / SR
    beat = 60.0 / bpm
    phase = np.mod(t, beat)
    kick = np.sin(2 * np.pi * (50 * phase + 6 * (1 - np.exp(-phase * 30)))) * np.exp(-phase * 14) * 0.6
    rng = np.random.default_rng(7)
    off = np.mod(t + beat / 2, beat)
    hat = rng.standard_normal(n) * np.exp(-off * 60) * 0.12
    f0 = 110 * 2 ** (key / 12)
    bass = np.sin(2 * np.pi * f0 / 2 * t) * 0.22 * (0.4 + 0.6 * np.minimum(phase / beat * 2, 1))
    chord = sum(np.sin(2 * np.pi * f0 * 2 * r * t) for r in (1, 1.2, 1.5)) * 0.05
    steps = np.array([0, 3, 7, 10, 12, 10, 7, 3])
    idx = np.floor(t / (beat / 2)).astype(int) % len(steps)
    note_phase = np.mod(t, beat / 2)
    freq = f0 * 4 * 2 ** (steps[idx] / 12)
    melody = np.sin(2 * np.pi * np.cumsum(freq) / SR) * np.exp(-note_phase * 5) * 0.18
    mix = kick + hat + bass + chord + melody
    mix = mix / max(1e-9, np.abs(mix).max()) * 0.8
    if channels == 1:
        return mix[:, None]
    return np.stack([mix, np.roll(mix, 40)], axis=1)


def wav_bytes(samples):
    import soundfile as sf
    out = io.BytesIO()
    sf.write(out, samples, SR, format='WAV', subtype='PCM_16')
    return out.getvalue()


def b64(raw):
    return base64.b64encode(raw).decode()


class CheckFailed(Exception):
    pass


def need(ok, message):
    if not ok:
        raise CheckFailed(message)


def audio_facts(raw, min_seconds=0.3, silent_ok=False):
    import numpy as np
    import soundfile as sf
    data, rate = sf.read(io.BytesIO(raw), always_2d=True)
    need(data.size > 0, 'leere Audiodatei')
    need(bool(np.isfinite(data).all()), 'nicht endliche Samples')
    seconds = len(data) / rate
    rms = float(np.sqrt(np.mean(np.square(data))))
    peak = float(np.abs(data).max())
    need(seconds >= min_seconds, 'zu kurz: %.2f s' % seconds)
    need(silent_ok or rms > 1e-4, 'Stille (RMS %.6f)' % rms)
    return {'seconds': round(seconds, 2), 'sampleRate': rate, 'channels': data.shape[1], 'rms': round(rms, 5), 'peak': round(peak, 4)}


# --- Pruefungen je Ergebnisart ---------------------------------------------------------------------------------------------
def check_audio(result, save, min_seconds=0.3):
    need(isinstance(result, dict) and result.get('audioBase64'), 'kein audioBase64; Felder: ' + ','.join(sorted(result or {})))
    raw = base64.b64decode(result['audioBase64'], validate=True)
    save('audio', raw)
    return audio_facts(raw, min_seconds)


def check_stems(result, save):
    stems = (result or {}).get('stems')
    need(isinstance(stems, dict) and stems, 'keine Stems; Felder: ' + ','.join(sorted(result or {})))
    facts = {}
    for name, value in stems.items():
        raw = base64.b64decode(value, validate=True)
        save(name, raw)
        facts[name] = audio_facts(raw, 1.0, silent_ok=True)
    need(any(f['rms'] > 1e-4 for f in facts.values()), 'alle Stems still')
    return {'stems': facts, 'residualDb': result.get('residualDb'), 'melodyAvailable': result.get('melodyAvailable')}


def check_text(result, _save, contains=None):
    text = str((result or {}).get('text') or '').strip()
    need(text, 'leerer Text; Felder: ' + ','.join(sorted(result or {})))
    if contains:
        need(re.search(contains, text, re.I), 'erwartet /%s/, bekommen: %s' % (contains, text[:200]))
    return {'text': text[:400]}


def check_beats(result, _save, bpm):
    got = float((result or {}).get('bpm') or 0)
    # Halbes/doppeltes Tempo ist musikalisch gleichwertig.
    need(any(abs(got * f - bpm) <= 3 for f in (0.5, 1, 2)), 'BPM %.1f statt %s' % (got, bpm))
    return {'bpm': got, 'beats': len(result.get('beats') or [])}


def check_embedding(result, _save):
    value = result
    for key in ('embedding', 'embeddings', 'audioEmbedding'):
        if isinstance(result, dict) and result.get(key):
            value = result[key]
            break
    while isinstance(value, list) and value and isinstance(value[0], list):
        value = value[0]
    need(isinstance(value, list) and len(value) >= 128, 'kein Embedding')
    norm = math.sqrt(sum(float(x) ** 2 for x in value))
    need(math.isfinite(norm) and norm > 0, 'Embedding ohne Norm')
    return {'dims': len(value), 'norm': round(norm, 4)}


def check_sections(result, _save):
    need(isinstance((result or {}).get('sections'), list) and result['sections'], 'keine Abschnitte')
    return {'sections': result['sections'][:6]}


def check_dsp(result, _save, seconds):
    need(abs(float((result or {}).get('durationSeconds') or 0) - seconds) < 0.2, 'Dauer falsch')
    need(float(result.get('rms') or 0) > 0.01 and len(result.get('chromaMean') or []) == 12, 'Messwerte unplausibel')
    return {k: result.get(k) for k in ('durationSeconds', 'rms', 'peak', 'spectralCentroidHz')}


def check_midi(result, _save):
    raw = base64.b64decode((result or {}).get('midiBase64') or '')
    need(raw[:4] == b'MThd', 'keine MIDI-Datei')
    need(int(result.get('noteCount') or 0) > 3, 'zu wenige Noten: %s' % result.get('noteCount'))
    return {'noteCount': result['noteCount'], 'midiBytes': len(raw)}


def check_plan(result, _save):
    need((result or {}).get('audioCodes'), 'Planer ohne Audio-Codes')
    return {'metadata': result.get('metadata')}


def check_gui(result, _save):
    text = json.dumps(result, ensure_ascii=False)
    need('128' in text, 'Tempo 128 nicht erkannt: ' + text[:200])
    return {'answer': text[:300]}


# --- Durchgang A: direkt am Pod --------------------------------------------------------------------------------------------
def direct_cases(role):
    song = {'audioBase64': b64(wav_bytes(fixture(120, 12)))}
    return {
        'brain': [
            ('qwen38-27b-fp8', 'llm', {'prompt': 'Welche Hauptstadt hat Frankreich? Antworte mit einem Wort.', 'enableThinking': False, 'maxTokens': 32},
             lambda r, s: check_text(r, s, 'Paris')),
        ],
        'audio-brain': [
            ('qwen3-4b', 'gui.execute', {'instruction': 'Set the tempo to 128 BPM.', 'allowedCommands': ['transport.setTempo']}, check_gui),
        ],
        'ears': [
            ('beat-this', 'audio.analyze', song, lambda r, s: check_beats(r, s, 120)),
            ('dsp-analysis', 'analyze', song, lambda r, s: check_dsp(r, s, 12)),
            ('basic-pitch', 'analyze', song, check_midi),
            ('clap-music', 'embed', song, check_embedding),
            ('songformer', 'audio.analyze', song, check_sections),
            ('moss-music-8b-instruct', 'understand', {**song, 'question': 'Describe tempo, rhythm and instrumentation in two sentences.', 'maxTokens': 160}, check_text),
        ],
        'voice': [
            ('qwen3-tts-17b', 'tts', {'text': 'Willkommen im Studio. Heute testen wir jede Stimme.', 'language': 'German', 'speaker': 'Ryan'}, lambda r, s: check_audio(r, s, 1.0)),
            ('qwen3-tts-voicedesign', 'tts', {'text': 'Der Bass kommt gleich zurück.', 'language': 'German', 'instruct': 'Tiefe, ruhige, warme Männerstimme.'}, lambda r, s: check_audio(r, s, 0.8)),
            ('moss-soundeffect-v2.0', 'generate', {'prompt': 'Heavy rain on a tin roof with distant thunder', 'maxDuration': 5}, lambda r, s: check_audio(r, s, 2.0)),
            ('acestep-v15-xl-base', 'song', {'prompt': 'deep house loop, warm bass, 122 bpm, instrumental', 'durationSeconds': 12}, lambda r, s: check_audio(r, s, 8.0)),
        ],
        'music': [
            ('acestep-v15-xl-turbo', 'song', {'prompt': 'driving techno, rolling bassline, 132 bpm, instrumental', 'durationSeconds': 15}, lambda r, s: check_audio(r, s, 10.0)),
            ('acestep-5hz-lm-4b', 'song', {'prompt': 'melodic techno with airy pads', 'durationSeconds': 10}, check_plan),
        ],
        'studio': [
            ('bs-roformer-sw-6stem', 'stem.separate', song, check_stems),
            ('mvsep-mega-53', 'stem.separate', song, check_stems),
            ('mel-roformer-bve', 'stem.separate', song, check_stems),
            ('mel-roformer-dereverb', 'stem.separate', song, check_stems),
            ('sonicmaster', 'audio.master', {**song, 'prompt': 'Increase clarity and tighten the low end'}, lambda r, s: check_audio(r, s, 8.0)),
        ],
        'song': [
            ('yue2-3b', 'song', {'style': 'upbeat synth pop, female vocals, 118 bpm', 'lyrics': '[Verse]\nLights are waking up the town\nWe are dancing, never down', 'planning': 'full'}, lambda r, s: check_audio(r, s, 3.0)),
        ],
        'vis': [],
    }[role]


# --- Laufzeit ---------------------------------------------------------------------------------------------------------------
class Run:
    def __init__(self, output, hard_minutes, token):
        self.output = output
        self.token = token
        self.started = time.time()
        self.hard = hard_minutes * 60
        self.lock = threading.Lock()
        self.roles = {}
        self.app_ready = threading.Event()
        self.app_failed = threading.Event()
        self.app_token = secrets.token_hex(32)
        self.secrets = [token, self.app_token]
        self.report = {'startedAt': int(self.started), 'hardMinutes': hard_minutes, 'roles': self.roles, 'app': {}, 'errors': []}

    def remaining(self):
        return self.started + self.hard - CLEANUP_RESERVE_SECONDS - time.time()

    def minute(self):
        return round((time.time() - self.started) / 60, 2)

    def log(self, **fields):
        with self.lock:
            print(json.dumps({'min': self.minute(), **fields}, ensure_ascii=False)[:900], flush=True)
            self.save()

    def save(self):
        self.output.mkdir(parents=True, exist_ok=True)
        (self.output / 'report.json').write_text(redact_json(self.report, self.secrets))

    def case(self, role, phase, name, fn):
        """Fuehrt einen Testfall aus und haelt Ergebnis, Dauer und Fehlertext fest."""
        row = {'phase': phase, 'name': name, 'passed': False}
        begin = time.time()

        def save(label, raw):
            store_clip(self.output / 'clips', '%s-%s-%s-%s' % (phase, role, name, label), raw)
        if self.remaining() < 15:
            row['error'] = 'nicht gelaufen: Zeitgrenze'
            row['skipped'] = True
        else:
            try:
                row['facts'] = fn(save)
                row['passed'] = True
            except Exception as exc:      # noqa: BLE001 - jeder Fehler ist ein Befund
                row['error'] = redact(type(exc).__name__ + ': ' + str(exc), self.secrets)[:700]
        row['seconds'] = round(time.time() - begin, 1)
        self.roles[role].setdefault('cases', []).append(row)
        self.log(role=role, phase=phase, case=name, passed=row['passed'], seconds=row['seconds'], **({'error': row['error']} if 'error' in row else {}))
        return row['passed']


def redact_json(value, secrets_):
    text = json.dumps(value, ensure_ascii=False, indent=2)
    for item in secrets_:
        if item:
            text = text.replace(item, '<redacted>')
    return text + '\n'


def store_clip(directory, name, raw):
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / (re.sub(r'[^A-Za-z0-9_.-]+', '_', name) + '.mp3')
    subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', 'pipe:0', '-b:a', '128k', str(target)],
                   input=raw, capture_output=True, timeout=60, check=False)


class Pod:
    def __init__(self, run, role, url, cert):
        self.run, self.role, self.url = run, role, url
        self.ctx = ssl.create_default_context(cafile=str(cert))

    def request(self, path, payload=None, token=None, timeout=60, method=None):
        headers = {'Authorization': 'Bearer ' + (self.run.token if token is None else token), 'Content-Type': 'application/json'}
        req = urllib.request.Request(self.url + path, headers=headers, method=method,
                                     data=None if payload is None else json.dumps(payload).encode())
        try:
            with urllib.request.urlopen(req, context=self.ctx, timeout=max(1, min(timeout, self.run.remaining()))) as response:
                return response.status, json.loads(response.read() or b'{}')
        except urllib.error.HTTPError as exc:
            try:
                return exc.code, json.loads(exc.read(65536))
            except ValueError:
                return exc.code, {}

    def infer(self, model, task, payload, timeout=420):
        status, body = self.request('/infer', {'task': task, 'model': model, 'input': payload}, timeout=timeout)
        if status != 200 or body.get('status') != 'success':
            _, detail = self.request('/status', timeout=20)
            last = [e.get('message') for e in detail.get('last_errors', []) if e.get('model') == model][-1:]
            raise CheckFailed('HTTP %s %s; Pod meldet: %s' % (status, json.dumps(body)[:200], last))
        return body.get('result')


def app_call(run, path, payload=None, timeout=300, raw=None, content_type='application/json', headers=None):
    head = {'x-studio-token': run.app_token, 'Content-Type': content_type, **(headers or {})}
    data = raw if raw is not None else (None if payload is None else json.dumps(payload).encode())
    req = urllib.request.Request(APP_URL + path, headers=head, data=data)
    try:
        with urllib.request.urlopen(req, timeout=max(1, min(timeout, run.remaining()))) as response:
            return response.status, response.headers.get('Content-Type', ''), response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.headers.get('Content-Type', ''), exc.read(65536)


def app_json(run, path, payload=None, **kw):
    status, _, body = app_call(run, path, payload, **kw)
    need(status == 200, '%s HTTP %s: %s' % (path, status, body[:300].decode('utf-8', 'replace')))
    return json.loads(body)


def app_audio(run, path, payload, save, min_seconds):
    status, kind, body = app_call(run, path, payload)
    need(status == 200, '%s HTTP %s: %s' % (path, status, body[:300].decode('utf-8', 'replace')))
    if 'json' in kind:
        parsed = json.loads(body)
        need(parsed.get('audioBase64'), 'JSON ohne Audio: ' + ','.join(sorted(parsed)))
        body = base64.b64decode(parsed['audioBase64'])
    save('audio', body)
    return audio_facts(body, min_seconds)


TASK_LOCKS = {}


def orchestrate(run, task, model, payload, timeout=420):
    # Die App laesst je Task nur wenige gleichzeitige Auftraege zu (jobManager.ts) und lehnt weitere ab statt sie einzureihen.
    with run.lock:
        lock = TASK_LOCKS.setdefault(task, threading.Lock())
    with lock:
        result = app_json(run, '/api/ai/orchestrate', {'userId': 'fleet-test', 'task': task, 'model': model, 'input': payload}, timeout=timeout)
    need(result.get('provider') != 'local', 'Antwort kam nicht vom Pod: ' + str(result.get('provider')))
    value = result.get('result')
    # Der Pod-Umschlag {status, result} ist je nach Weg schon entpackt.
    if isinstance(value, dict) and value.get('status') == 'success' and isinstance(value.get('result'), (dict, list)):
        value = value['result']
    return value


# --- Durchgang B: ueber die App ------------------------------------------------------------------------------------------------
def app_cases(run, role):
    # Mono und kurz: JSON-Bodies der App sind auf 1 MB begrenzt (server/apiBodyLimits.ts).
    small_raw = wav_bytes(fixture(140, 7, channels=1, key=3))
    small = {'audioBase64': b64(small_raw)}

    def stream(_save):
        status, _, body = app_call(run, '/api/ai/complete/stream', {'prompt': 'Zähle von eins bis fünf.', 'maxTokens': 64})
        text = body.decode('utf-8', 'replace')
        need(status == 200 and 'event: token' in text and 'event: done' in text, 'kein vollstaendiger Strom: ' + text[-300:])
        return {'tokens': text.count('event: token')}

    def generate(_save):
        out = app_json(run, '/api/ai/generate', {'prompt': 'Acid techno, 138 bpm, offbeat hats'})
        need(out.get('source') != 'local', 'lokaler Ersatz statt Modell')
        patterns = out.get('patterns') or {}
        need(all(len(patterns.get(k) or []) == 16 for k in ('kick', 'hat', 'clap', 'synth')), 'Patterns unvollstaendig')
        return {'bpm': out.get('bpm'), 'genre': out.get('genre'), 'source': out.get('source')}

    def describe(_save):
        out = app_json(run, '/api/ai/describe', {'prompt': 'Wie bekomme ich Kick und Bass sauber getrennt?'})
        need(out.get('provider') and len(out.get('ai') or '') > 20, 'keine Modellantwort: ' + str(out)[:200])
        return {'provider': out['provider'], 'text': out['ai'][:300]}

    def complete(_save):
        out = app_json(run, '/api/ai/complete', {'prompt': 'Wie viele Saiten hat eine normale Geige? Antworte nur mit der Zahl.', 'maxTokens': 256})
        need(re.search(r'\b(4|vier)\b', out.get('text') or '', re.I), 'falsch: ' + str(out)[:200])
        return {'provider': out.get('provider'), 'model': out.get('model'), 'latencyMs': out.get('latencyMs')}

    def executor(_save):
        cases = json.loads((ROOT / 'scripts/production/executor-cases.json').read_text())
        chosen = {}
        for item in cases:
            chosen.setdefault(item['expected'][0]['pluginId'], item)
        holdout = json.loads((ROOT / 'scripts/production/executor-holdout-cases.json').read_text())
        items = list(chosen.values()) + (holdout if isinstance(holdout, list) else [])[:6]

        def norm(value):
            return ' '.join(json.dumps(value, ensure_ascii=False).casefold().split())
        wrong = []
        for item in items:
            if run.remaining() < 30:
                raise CheckFailed('Zeitgrenze im Executor-Test')
            status, _, body = app_call(run, '/api/ai/executor', {'task': item['task']}, timeout=60)
            out = json.loads(body or b'{}')
            if status != 200 or norm(out.get('commands')) != norm(item['expected']):
                wrong.append({'id': item['id'], 'status': status, 'commands': out.get('commands'), 'errors': str(out.get('errors') or out.get('error'))[:160]})
        need(not wrong, '%d von %d falsch: %s' % (len(wrong), len(items), json.dumps(wrong, ensure_ascii=False)[:600]))
        return {'cases': len(items)}

    def stems(save):
        raw = wav_bytes(fixture(100, 15, key=5))
        boundary = uuid.uuid4().hex
        body = b''.join([
            ('--%s\r\nContent-Disposition: form-data; name="mode"\r\n\r\n5stem\r\n' % boundary).encode(),
            ('--%s\r\nContent-Disposition: form-data; name="file"; filename="functional-test.wav"\r\nContent-Type: audio/wav\r\n\r\n' % boundary).encode(),
            raw, ('\r\n--%s--\r\n' % boundary).encode()])
        status, _, answer = app_call(run, '/api/separate-stems', raw=body, content_type='multipart/form-data; boundary=' + boundary, timeout=420)
        need(status == 200, 'HTTP %s: %s' % (status, answer[:300].decode('utf-8', 'replace')))
        out = json.loads(answer)
        need(set(out.get('stems') or {}) == {'vocals', 'lows', 'mids', 'highs', 'melody'}, 'Stems: ' + str(sorted(out.get('stems') or {})))
        facts = {}
        for name, url in out['stems'].items():
            if not url.startswith('/'):
                continue
            code, _, data = app_call(run, url)
            need(code == 200, 'Stem %s nicht abrufbar: HTTP %s' % (name, code))
            save(name, data)
            facts[name] = audio_facts(data, 5.0, silent_ok=True)
        return {'stems': facts, 'residualDb': out.get('residualDb'), 'storage': out.get('storage'), 'librarySaved': out.get('librarySaved')}

    def via(task, model, payload, check):
        return lambda save: check(orchestrate(run, task, model, payload), save)

    return {
        'brain': [('app-complete', complete), ('app-complete-stream', stream), ('app-generate', generate), ('app-describe', describe)],
        'audio-brain': [('app-executor', executor)],
        'ears': [
            ('app-beat-this', via('audio.analyze', 'beat-this', small, lambda r, s: check_beats(r, s, 140))),
            ('app-dsp-analysis', via('audio.analyze', 'dsp-analysis', small, lambda r, s: check_dsp(r, s, 7))),
            ('app-basic-pitch', via('audio.analyze', 'basic-pitch', small, check_midi)),
            ('app-songformer', via('audio.analyze', 'songformer', small, check_sections)),
            ('app-clap', via('audio.embed', 'clap-music', small, check_embedding)),
            ('app-moss-music', via('audio.understand', 'moss-music-8b-instruct', {**small, 'question': 'Is there a drum beat? Answer briefly.', 'maxTokens': 80}, check_text)),
        ],
        'voice': [
            ('app-tts', lambda s: app_audio(run, '/api/voice/tts', {'text': 'Am 17.09. um 20:30 Uhr startet das Set mit 128 BPM.', 'language': 'German'}, s, 1.5)),
            # Dieselben Felder, die voiceMONK fuer eine Frauenstimme schickt: belegt den Stimmnamen am echten Modell.
            ('app-tts-serena', lambda s: app_audio(run, '/api/voice/tts', {'text': 'Willkommen zur Generalprobe.', 'language': 'German', 'speaker': 'Serena', 'instruct': 'leise und ruhig sprechen'}, s, 0.8)),
            ('app-voicedesign', via('tts', 'qwen3-tts-voicedesign', {'text': 'Hands up, here comes the drop!', 'language': 'English', 'instruct': 'Energetic young female festival MC.'}, lambda r, s: check_audio(r, s, 0.8))),
            ('app-sound', lambda s: app_audio(run, '/api/sound/generate', {'kind': 'oneshot', 'prompt': 'Analog clap one-shot, dry and tight', 'durationSeconds': 3}, s, 1.0)),
            ('app-acestep-complete', via('song', 'acestep-v15-xl-base', {'aceTask': 'complete', 'tracks': ['strings'], 'contextAudio': [{'id': 'ctx', 'audioBase64': small['audioBase64']}], 'prompt': 'add warm strings'}, lambda r, s: check_audio(r, s, 3.0))),
        ],
        'music': [
            ('app-voice-sing', lambda s: app_audio(run, '/api/voice/sing', {'text': 'Wir tanzen durch die Nacht, bis der Morgen erwacht'}, s, 3.0)),
            ('app-acestep-turbo', via('song', 'acestep-v15-xl-turbo', {'prompt': 'liquid drum and bass, 174 bpm, instrumental', 'durationSeconds': 20}, lambda r, s: check_audio(r, s, 15.0))),
            ('app-planner', via('song', 'acestep-5hz-lm-4b', {'prompt': 'slow ambient piece with piano', 'durationSeconds': 12}, check_plan)),
        ],
        'studio': [
            ('app-separate-stems', stems),
            ('app-bve', via('stem.separate', 'mel-roformer-bve', small, check_stems)),
            ('app-dereverb', via('stem.separate', 'mel-roformer-dereverb', small, check_stems)),
            ('app-mega53', via('stem.separate', 'mvsep-mega-53', small, check_stems)),
            ('app-sonicmaster', via('audio.master', 'sonicmaster', {**small, 'prompt': 'Warmer, louder, club ready'}, lambda r, s: check_audio(r, s, 5.0))),
        ],
        'song': [('app-song-generate', lambda s: app_audio(run, '/api/song/generate', {'prompt': 'Sommer am Meer, wir singen laut', 'style': 'german pop, male vocals', 'durationSeconds': 20, 'bpm': 104}, s, 3.0))],
        'vis': [('app-visual-out', lambda s: visual_app(run))],
    }[role]


# --- vis --------------------------------------------------------------------------------------------------------------------
def features(t, bpm):
    phase = (t * bpm / 60) % 1
    return {'bass': max(0.0, 1 - phase * 2), 'mid': 0.5, 'treble': 0.3 + 0.3 * (phase > 0.5), 'rms': 0.5, 'onset': 1.0 if phase < 0.1 else 0.0,
            'energy': 0.7, 'bpm': bpm, 'beatPhase': phase, 'barPhase': (t * bpm / 240) % 1, 'melodyStrength': 0.6, 'melodyPitch': (t / 4) % 1}


def visual_direct(pod, run, config, bpm, seconds, controls=()):
    """Startet eine Sitzung, spielt Features ein, schneidet den H.264-Strom mit und zaehlt dekodierte Bilder."""
    status, body = pod.request('/visual/session', config, timeout=90)
    need(status == 200, 'Start HTTP %s: %s' % (status, str(body)[:300]))
    clip = run.output / 'clips' / ('visual-%s.ts' % config['resolution'])
    clip.parent.mkdir(parents=True, exist_ok=True)
    try:
        req = urllib.request.Request(pod.url + '/visual/stream', headers={'Authorization': 'Bearer ' + run.token})
        stop = threading.Event()

        def feed():
            begin = time.time()
            while not stop.is_set():
                try:
                    pod.request('/visual/features', features(time.time() - begin, bpm), timeout=5)
                except OSError:
                    pass
                time.sleep(1 / 30)
        feeder = threading.Thread(target=feed, daemon=True)
        feeder.start()
        begin = time.time()
        first = None
        pending = list(controls)
        with urllib.request.urlopen(req, context=pod.ctx, timeout=30) as response, clip.open('wb') as out:
            while time.time() - begin < seconds:
                chunk = response.read1(65536)
                if not chunk:
                    break
                first = first or time.time() - begin
                out.write(chunk)
                if pending and time.time() - begin > seconds * 0.4:
                    path, payload = pending.pop(0)
                    code, answer = pod.request(path, payload, timeout=10)
                    need(code == 200, '%s HTTP %s: %s' % (path, code, str(answer)[:200]))
        stop.set()
        feeder.join(6)
        need(not pending, 'nicht alle Steuerbefehle gesendet')
        code, info = pod.request('/visual/status')
        probe = subprocess.run(['ffprobe', '-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries',
                                'stream=codec_name,width,height,nb_read_frames', '-of', 'json', str(clip)], capture_output=True, text=True, timeout=90)
        stream = (json.loads(probe.stdout or '{}').get('streams') or [{}])[0]
        frames = int(stream.get('nb_read_frames') or 0)
        rate = frames / max(1.0, seconds - (first or 0))
        facts = {'firstByteS': round(first or -1, 2), 'frames': frames, 'fps': round(rate, 1), 'width': stream.get('width'), 'height': stream.get('height'),
                 'codec': stream.get('codec_name'), 'status': {k: v for k, v in info.items() if not isinstance(v, (dict, list))} if code == 200 else code}
        still = clip.with_suffix('.jpg')
        subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-ss', str(max(0, seconds / 2)), '-i', str(clip), '-frames:v', '1', str(still)], timeout=60, check=False)
        need(rate >= config['fps'] * 0.8, 'zu wenige Bilder: ' + json.dumps(facts))
        return facts
    finally:
        pod.request('/visual/session', method='DELETE', timeout=30)


def visual_app(run):
    """Ueber die App: mixerMONK-Halter werden, Visuals einschalten, Features senden, Bilder vom Pod zaehlen."""
    done = subprocess.run(['node', str(ROOT / 'scripts/production/fleet-visual-app-probe.mjs')], capture_output=True, text=True, timeout=90,
                          env={'PATH': os.environ['PATH'], 'APP_URL': APP_URL, 'STUDIO_ACCESS_TOKEN': run.app_token}, cwd=ROOT)
    line = (done.stdout.strip().splitlines() or ['{}'])[-1]
    try:
        facts = json.loads(line)
    except ValueError:
        facts = {}
    need(done.returncode == 0 and facts.get('passed'), 'App-Visuals: ' + (json.dumps(facts) if facts else done.stderr[-300:]))
    return facts


def vram_window(pod):
    """Ein Messfenster ueber alle Faelle der Rolle (vis hat keine Modelle und keinen VRAM-Bericht)."""
    try:
        pod.request('/vram/report', {'action': 'start', 'durationSeconds': 600, 'intervalSeconds': 1, 'users': 1}, timeout=15)
    except (OSError, ValueError):
        pass


def usage_facts(run, role, pod):
    """Beiwerk fuer TODO 4.5: Speicherspitze vom Pod, Auftraege und Kosten aus der App. Faellt es aus, bleibt die Rolle gruen."""
    facts = {}
    try:
        code, report = pod.request('/vram/report', timeout=15)
        if code == 200 and report.get('gpu', {}).get('gpuVisible'):
            load = report.get('load') or {}
            facts['vram'] = {'usedMb': report['gpu'].get('usedMb'), 'totalMb': report['gpu'].get('totalMb'), 'peakMb': load.get('peakMb'),
                             'gpuLoadAvgPercent': load.get('avgUtilizationPercent'), 'gpuLoadPeakPercent': load.get('peakUtilizationPercent'), 'samples': load.get('sampleCount')}
    except (OSError, ValueError, AttributeError):
        pass
    try:
        roles = json.loads(app_call(run, '/api/ai/fleet/status', timeout=10)[2])['podUsage']['roles']
        facts['app'] = next({k: r.get(k) for k in ('jobs', 'busyMs', 'eurPerHour', 'busyCostEur')} for r in roles if r['pod'] == role)
    except (OSError, ValueError, KeyError, TypeError, StopIteration):
        pass
    return facts


# --- Ablauf je Rolle -----------------------------------------------------------------------------------------------------------
def test_role(run, role, pod, models, expected):
    row = run.roles[role]
    code, _ = pod.request('/models', token='invalid-functional-test-token')
    row['rejectsInvalidAuth'] = code == 401
    _, listing = pod.request('/models')
    loaded = {m['id']: m for m in listing.get('models', []) if m.get('loaded')}
    row['loaded'] = sorted(loaded)
    row['identityOk'] = set(loaded) == set(expected) and all(
        loaded[m].get('repository') == models[m].get('repository') and loaded[m].get('revision') == models[m].get('revision') for m in expected if m in loaded)
    if role != 'vis':
        vram_window(pod)
    for model, task, payload, check in direct_cases(role):
        run.case(role, 'A', model, lambda save, a=(model, task, payload, check): a[3](pod.infer(a[0], a[1], a[2]), save))
    if role == 'vis':
        def render(_save):
            code_, proof = pod.request('/diagnostics/render', timeout=120)
            need(code_ == 200 and proof.get('passed') is True, str(proof)[:300])
            return proof
        run.case(role, 'A', 'webgl-render', render)
        run.case(role, 'A', 'visual-1080p30', lambda _s: visual_direct(pod, run, {'resolution': '1080p', 'fps': 30, 'effects': 'auto'}, 126, 15))
        run.case(role, 'B', 'visual-1440p30-controls', lambda _s: visual_direct(
            pod, run, {'resolution': '1440p', 'fps': 30, 'effects': 'auto', 'maxEffects': 4, 'seed': 11}, 126, 15,
            controls=[('/visual/track', {'artist': 'Test', 'title': 'Funktionslauf', 'key': '8A'}), ('/visual/phase', {'phase': 'peak'}), ('/visual/effects', {'effects': 'off'})]))
    # Durchgang B wartet auf die App; faellt sie aus, ist das ein eigener Befund.
    while not run.app_ready.is_set() and not run.app_failed.is_set() and run.remaining() > 20:
        time.sleep(1)
    # Die App nimmt einen fertigen Pod erst nach ihrem eigenen Health-Check in den Router auf; die Dauer ist ein Messwert.
    begin = time.time()
    while run.app_ready.is_set() and time.time() - begin < 75 and run.remaining() > 20:
        try:
            entry = json.loads(app_call(run, '/api/ai/fleet/status', timeout=10)[2])['podHealth']['roles'].get(role)
            if not entry or entry.get('inRotation'):
                row['appRotationSeconds'] = round(time.time() - begin, 1)
                break
        except (OSError, ValueError, KeyError):
            pass
        time.sleep(1)
    for name, fn in app_cases(run, role):
        if not run.app_ready.is_set():
            run.roles[role].setdefault('cases', []).append({'phase': 'B', 'name': name, 'passed': False, 'error': 'App nicht bereit'})
            continue
        run.case(role, 'B', name, fn)
    row['usage'] = usage_facts(run, role, pod)


def start_app(run, state, image):
    """Startet die App (Produktions-Image oder lokaler Build) mit den acht Pod-Adressen; nie mit Vast-Schluessel."""
    ca = run.output.parent / 'fleet-test-ca.pem'
    ca.write_text(''.join(Path(item['cert']).read_text() for item in [*state['instances'].values(), *state.get('hedges', {}).values()]))
    ca.chmod(0o644)
    env = {'NODE_ENV': 'production', 'PORT': '8080', 'STUDIO_ACCESS_TOKEN': run.app_token, 'SESSION_SECRET': secrets.token_hex(32),
           'AI_GPU_PROVIDER': 'vast', 'AI_FLEET_MODE': 'pods', 'AI_MODE': 'off', 'AI_POD_TOKEN': run.token, 'ENABLE_STEMS': '0',
           # Der Test buendelt in Minuten, was Nutzer ueber Stunden abrufen; die Kostenbremse (10/min) ist nicht Gegenstand dieses Laufs.
           'API_EXPENSIVE_RATE_LIMIT_MAX': '1000', 'API_RATE_LIMIT_MAX': '1000'}
    for role, item in state['instances'].items():
        key = role.upper().replace('-', '_')
        env['VAST_POD_URL_' + key] = 'https://%s:%d' % ((item['host'], item['fixedPort']) if item.get('fixedPort') else (fixed_address(role), FIXED_PORTS[role]))
        env['VAST_POD_EUR_PER_HOUR_' + key] = str(item.get('eurPerHour') or 0.5)
        env['VAST_POD_ID_' + key] = str(item.get('id') or 1)
    log = (run.output / 'app.log.raw').open('wb')
    if image:
        env['NODE_EXTRA_CA_CERTS'] = '/etc/fleet-ca.pem'
        env_file = run.output.parent / 'fleet-test-app.env'
        env_file.touch(mode=0o600)
        env_file.write_text('\n'.join(k + '=' + v for k, v in env.items()) + '\n')
        command = ['docker', 'run', '--rm', '--name', 'fleet-functional-app', '--network', 'host', '--env-file', str(env_file),
                   '-v', str(ca) + ':/etc/fleet-ca.pem:ro', image]
        process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT)
    else:
        env['NODE_EXTRA_CA_CERTS'] = str(ca)
        process = subprocess.Popen(['node', 'dist/server.cjs'], cwd=ROOT, env={'PATH': os.environ['PATH'], 'HOME': os.environ.get('HOME', '/tmp'), **env},
                                   stdout=log, stderr=subprocess.STDOUT)
    run.app_process = process
    begin = time.time()
    while time.time() - begin < 120 and process.poll() is None:
        try:
            if json.loads(app_call(run, '/api/health', timeout=5)[2]).get('status') == 'ok':
                mode = app_json(run, '/api/ai/mode', {'mode': 'on-with-visuals', 'source': 'functional-test'})
                run.report['app'] = {'healthy': True, 'startSeconds': round(time.time() - begin, 1), 'mode': mode.get('mode')}
                run.app_ready.set()
                run.log(app='bereit', seconds=run.report['app']['startSeconds'])
                return
        except (OSError, ValueError, CheckFailed) as exc:
            run.report['app'] = {'healthy': False, 'error': redact(str(exc), run.secrets)[:300]}
        time.sleep(1)
    run.app_failed.set()
    run.log(app='nicht bereit', detail=run.report['app'])


def stop_app(run, image):
    process = getattr(run, 'app_process', None)
    if process and process.poll() is None:
        if image:
            subprocess.run(['docker', 'stop', '-t', '5', 'fleet-functional-app'], capture_output=True, timeout=60)
        process.terminate()
        try:
            process.wait(15)
        except subprocess.TimeoutExpired:
            process.kill()
    raw = run.output / 'app.log.raw'
    if raw.exists():
        (run.output / 'app.log').write_text(redact(raw.read_text(errors='replace')[-400_000:], run.secrets))
        raw.unlink()


def fixed_address(role):
    """Feste Adresse je Rolle fuer die App (TEST-NET-2, nie geroutet); welcher Host dahinter liegt, steht erst nach dem Laden fest."""
    return '198.51.100.%d' % (FIXED_PORTS[role] - 44300)


def dual_certificate(directory, role, host):
    """Wie `vast-pods.certificate`, zusaetzlich gueltig fuer die feste Adresse der Rolle."""
    if not ipaddress.ip_address(host).is_global:
        raise RuntimeError('Vast host must have a public IP')
    cert, key = directory / (role + '.crt'), directory / (role + '.key')
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key), '-out', str(cert), '-days', '2',
                    '-subj', '/CN=audiomonastry-' + role, '-addext', 'subjectAltName=IP:%s,IP:%s' % (host, fixed_address(role.removesuffix('-hedge')))],
                   capture_output=True, check=True)
    key.chmod(0o600)
    return cert, key


def forward(role, host, real):
    """TLS bleibt Ende-zu-Ende: nur Zieladresse und -port werden umgeschrieben."""
    subprocess.run(['sudo', 'iptables', '-t', 'nat', '-A', 'OUTPUT', '-p', 'tcp', '-d', fixed_address(role), '--dport', str(FIXED_PORTS[role]),
                    '-j', 'DNAT', '--to-destination', '%s:%d' % (host, real)], check=True, capture_output=True)


def lacks_nvenc(pod):
    try:
        code, caps = pod.request('/visual/capabilities', timeout=60)
    except OSError:
        return False
    return code == 200 and isinstance(caps, dict) and caps.get('nvenc') is False


# Lauf 52828059652: ears hing auf zwei L40S 24 min ohne offenen Port. Laengste gute Funkstille bisher: rund 7 min (brain).
SILENT_LIMIT_SECONDS = 600


def first_ready(run, vast, role, candidates, live, row):
    """Wartet, bis einer der gemieteten Hosts der Rolle bereit ist, und loescht den anderen sofort.
    'failed' = der letzte verbliebene Pod hat aufgegeben (seine geladenen Modelle werden trotzdem geprueft)."""
    alive = [{'item': item, 'name': name, 'pod': None, 'state': None} for name, item in candidates]

    def note(cand, state, **extra):
        if state != cand['state']:
            cand['state'] = state
            row.setdefault('timeline', []).append({'min': run.minute(), 'host': cand['name'], 'state': state})
            run.log(role=role, host=cand['name'], state=state, **extra)

    def drop(cand):
        alive.remove(cand)
        try:
            vast.destroy(cand['item']['id'])
        except Exception:      # noqa: BLE001 - der Abschluss loescht nochmals und bestaetigt am Inventar
            pass

    def win(cand, outcome):
        for other in [c for c in alive if c is not cand]:
            drop(other)
        row['host'] = cand['name']
        return cand['item'], cand['pod'], outcome

    while run.remaining() > 45:
        for cand in list(alive):
            inst = live.get(str(cand['item']['id'])) or {}
            status = str(inst.get('actual_status') or inst.get('cur_state') or 'unbekannt')
            if status == 'geloescht':
                note(cand, status)
                if len(alive) == 1:
                    raise CheckFailed('Vast-Instanz nicht mehr im Bestand')
                alive.remove(cand)
                continue
            if not cand['pod']:
                note(cand, status)
                failure = vast.provider_failure(inst) if inst else None
                if failure or status in ('exited', 'offline'):
                    if len(alive) == 1:
                        raise CheckFailed('Vast-Instanz %s %s' % (status, failure or ''))
                    drop(cand)
                    continue
                ports = (inst.get('ports') or {}).get('8000/tcp') or []
                if not ports:
                    continue
                cand['pod'] = Pod(run, role, 'https://%s:%d' % (cand['item']['host'], int(ports[0]['HostPort'])), cand['item']['cert'])
                cand['port'] = int(ports[0]['HostPort'])
                row.setdefault('containerMinute', run.minute())
            try:
                code, body = cand['pod'].request('/ready', timeout=10)
            except OSError as exc:
                note(cand, 'noch nicht erreichbar: ' + type(exc).__name__)
                cand.setdefault('silentSince', time.time())
                if time.time() - cand['silentSince'] > SILENT_LIMIT_SECONDS:
                    note(cand, 'stumm, aufgegeben')
                    if len(alive) == 1:
                        raise CheckFailed('Container laeuft, antwortet aber seit %d min nicht' % (SILENT_LIMIT_SECONDS / 60))
                    drop(cand)
                continue
            cand.pop('silentSince', None)
            state = 'ready' if code == 200 else str(body.get('status') or body.get('detail') or code)
            if state == 'failed':
                detail = redact(json.dumps({k: body.get(k) for k in ('errorCode', 'errors', 'childExitCode')}, ensure_ascii=False), run.secrets)[:1500]
                row['startupError'] = detail
                note(cand, state, detail=detail)
                if len(alive) > 1:
                    drop(cand)
                    continue
            else:
                note(cand, state)
            if state == 'ready' and role == 'vis' and len(alive) > 1 and lacks_nvenc(cand['pod']):
                note(cand, 'ohne NVENC')      # CPU-Kodierung schafft 1440p30 nicht: der Zweit-Host uebernimmt
                drop(cand)
                continue
            if state in ('ready', 'failed'):
                forward(role, cand['item']['host'], cand['port'])
                return win(cand, state)
        time.sleep(3)
    raise CheckFailed('nicht rechtzeitig bereit: ' + ', '.join('%s=%s' % (c['name'], c['state']) for c in alive))


def unmeasured(fleet, role):
    """Nur Abruf-Rollen ohne Messwert pausieren: jede Pause kostet Mietzeit und kann die Karte kosten."""
    tiering = next((pod.get('tiering') or {} for pod in fleet['pods'] if pod['role'] == role), {})
    return tiering.get('startMode') == 'on-demand' and tiering.get('measuredReadySeconds') is None


def measure_resume(run, vast, item, live, row, role):
    """Pause und Aufwachen eines fertig geprueften Pods (TODO 4.1): Sekunden bis Container laeuft und bis `/ready`.
    Reiner Messwert, kein Pruefpunkt: scheitert das Aufwachen, steht der Grund im Bericht."""
    ident = str(item['id'])

    def wait(done, limit):
        begin = time.time()
        while time.time() - begin < limit and run.remaining() > 60:
            found = done(live.get(ident) or {})
            if found:
                return found
            time.sleep(1)
        return None

    if run.remaining() < 240:
        row['resume'] = {'skipped': 'Mietzeit zu knapp'}
        return
    result = row['resume'] = {}
    try:
        begin = time.time()
        vast.set_instance_state(ident, 'stopped')
        need(wait(vast.is_stopped, 90), 'Pause nicht bestaetigt')
        result['pausedAfterSeconds'] = round(time.time() - begin, 1)
        time.sleep(5)
        begin = time.time()
        vast.set_instance_state(ident, 'running')

        def port(inst):
            ports = (inst.get('ports') or {}).get('8000/tcp') or []
            return int(ports[0]['HostPort']) if inst.get('actual_status') == 'running' and ports else None
        found = wait(port, 420)
        need(found, 'GPU nicht zurueckbekommen: ' + str((live.get(ident) or {}).get('status_msg') or 'kein Start')[:160])
        result['containerSeconds'] = round(time.time() - begin, 1)
        pod = Pod(run, role, 'https://%s:%d' % (item['host'], found), item['cert'])

        def ready(_inst):
            try:
                return pod.request('/ready', timeout=5)[0] == 200
            except OSError:
                return False
        need(wait(ready, 420), 'nach dem Aufwachen nicht bereit')
        result['readySeconds'] = round(time.time() - begin, 1)
    except Exception as exc:      # noqa: BLE001 - Messung darf den Funktionstest nicht kippen
        result['error'] = redact(type(exc).__name__ + ': ' + str(exc), run.secrets)[:300]
    run.log(role=role, resume=result)


def role_worker(run, vast, role, candidates, live, models, expected):
    row = run.roles[role]
    item = candidates[0][1]
    try:
        item, pod, outcome = first_ready(run, vast, role, candidates, live, row)
        row['readiness'] = outcome
        row['readyMinute'] = run.minute()
        test_role(run, role, pod, models, expected)
        if os.environ.get('MEASURE_RESUME') == 'true' and unmeasured(vast.shared.load_fleet(), role):
            measure_resume(run, vast, item, live, row, role)
    except Exception as exc:      # noqa: BLE001
        row['error'] = redact(type(exc).__name__ + ': ' + str(exc), run.secrets)[:700]
        run.log(role=role, error=row['error'])
    finally:
        cases = row.get('cases', [])
        row['passed'] = bool(cases) and all(c['passed'] for c in cases) and row.get('identityOk') is True and row.get('rejectsInvalidAuth') is True
        try:
            text = vast.pod_log_text(item['id'], tail=1500)
            if text:
                (run.output / 'logs').mkdir(parents=True, exist_ok=True)
                (run.output / 'logs' / (role + '.log')).write_text(redact(text, run.secrets))
        except Exception:      # noqa: BLE001 - Log ist Zusatz, Loeschen ist Pflicht
            pass
        try:
            vast.destroy(item['id'])
            row['deletedMinute'] = run.minute()
        except Exception as exc:      # noqa: BLE001
            row['deleteError'] = type(exc).__name__      # der Abschluss loescht nochmals und bestaetigt am Inventar
        run.log(role=role, passed=row['passed'], deleted='deletedMinute' in row)


def rent(vast, args):
    """Mietet alle Rollen, ohne auf Bereitschaft zu warten. Neuer Plan nur, solange nachweislich nichts gemietet wurde."""
    os.environ.update(VAST_RENT_ONLY='1', VAST_EXECUTOR_GATE='parallel')
    vast.certificate = dual_certificate
    qa_spec = importlib.util.spec_from_file_location('fft_qa', ROOT / 'scripts/vast-http-fleet-qa.py')
    qa = importlib.util.module_from_spec(qa_spec)
    qa_spec.loader.exec_module(qa)
    request = SimpleNamespace(command='up', yes=True, plan=args.plan, images=args.images, state_dir=args.state_dir)
    for attempt in range(4):
        try:
            if vast.run(request):
                raise RuntimeError('Miete fehlgeschlagen')
            return json.loads((args.state_dir / 'state.json').read_text())
        except RuntimeError as exc:
            print(json.dumps({'rentAttempt': attempt + 1, 'error': redact(str(exc))[:300]}), flush=True)
            if attempt == 3 or not qa.may_replan_without_paid_retry(exc, args.state_dir / 'state.json'):
                raise
            inventory = args.plan.parent / 'fft-retry-inventory.json'
            inventory.write_text(json.dumps(json.loads(args.plan.read_text())['coldStartEvidence']['inventory']))
            subprocess.run([sys.executable, str(ROOT / 'scripts/vast-fleet-plan.py'), '--region', json.loads(vast.POLICY.read_text())['regionPolicy'],
                            '--output', str(args.plan), '--transfer-inventory', str(inventory), '--image-sizes', str(ROOT / 'deploy/vast/image-sizes.json')], check=True)
    raise RuntimeError('unreachable')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--plan', required=True, type=Path)
    parser.add_argument('--images', required=True, type=Path)
    parser.add_argument('--state-dir', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--hard-minutes', type=float, default=33)
    parser.add_argument('--app-image', help='Produktions-Image der App; ohne Angabe laeuft dist/server.cjs')
    args = parser.parse_args()
    if not 5 <= args.hard_minutes <= 36:
        raise SystemExit('--hard-minutes muss zwischen 5 und 36 liegen')
    vast = load_vast()
    models = vast.shared.load_models()
    fleet = vast.shared.load_fleet()
    expected = {pod['role']: pod['models'] for pod in fleet['pods'] + [fleet['visPod']]}
    run = Run(args.output, args.hard_minutes, os.environ['AI_POD_TOKEN'])
    run.secrets += [os.environ.get(k, '') for k in ('VAST_API_KEY', 'GHCR_PASSWORD', 'HF_TOKEN', 'CFS3_ACCESS_KEY', 'CFS3_SECRET_KEY')]

    def terminate(signum, _frame):
        raise SystemExit(128 + signum)
    signal.signal(signal.SIGTERM, terminate)
    done = threading.Event()
    try:
        state = rent(vast, args)
        hedges = state.get('hedges', {})
        run.started = state['startedAt']
        run.report.update(startedAt=int(run.started), eurPerHour=state.get('quotedHourlyEur'), instances={r: {k: i.get(k) for k in ('id', 'machineId', 'gpu', 'eurPerHour', 'downloadReported')}
                                                                                                         for r, i in state['instances'].items()})
        run.roles.update({role: {'eurPerHour': item.get('eurPerHour')} for role, item in state['instances'].items()})
        run.report['hedges'] = {r: {k: i.get(k) for k in ('id', 'machineId', 'gpu', 'eurPerHour')} for r, i in hedges.items()}
        run.log(rented=sorted(state['instances']), secondHosts=sorted(hedges))
        live, missing = {}, {}

        def poll():
            while not done.is_set():
                try:
                    now = {str(x['id']): x for x in vast.instances()}
                    for ident in set(live) - set(now):      # erst nach zwei fehlenden Abfragen als weg werten
                        missing[ident] = missing.get(ident, 0) + 1
                        if missing[ident] >= 2:
                            live[ident] = {'actual_status': 'geloescht'}
                    for ident in now:
                        missing.pop(ident, None)
                    live.update(now)
                except Exception:      # noqa: BLE001 - naechster Takt
                    pass
                done.wait(8)
        threading.Thread(target=poll, daemon=True).start()
        threading.Thread(target=start_app, args=(run, state, args.app_image), daemon=True).start()
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(lambda role: role_worker(run, vast, role, [('erst', state['instances'][role])] + ([('zweit', hedges[role])] if role in hedges else []),
                                                  live, models, expected[role]), state['instances']))
    except BaseException as exc:      # noqa: BLE001 - Bericht und Loeschen muessen immer laufen
        run.report['errors'].append(redact(type(exc).__name__ + ': ' + str(exc), run.secrets)[:500])
    finally:
        done.set()
        if (args.state_dir / 'state.json').exists():
            try:
                run.report['cleanupPassed'] = vast.run(SimpleNamespace(command='down', yes=True, state_dir=args.state_dir)) == 0
            except Exception as exc:      # noqa: BLE001
                run.report['cleanupPassed'] = False
                run.report['errors'].append('Loeschen: ' + redact(str(exc), run.secrets)[:200])
        else:
            run.report['cleanupPassed'] = True      # nichts gemietet
        run.report['rentalMinutes'] = run.minute() if run.roles else 0
        stop_app(run, args.app_image)
        rows = [c for r in run.roles.values() for c in r.get('cases', [])]
        run.report['summary'] = {phase: {'passed': sum(c['passed'] for c in rows if c['phase'] == phase), 'total': sum(c['phase'] == phase for c in rows)} for phase in 'AB'}
        wanted = {part.strip() for part in os.environ.get('VAST_ONLY_ROLES', '').split(',') if part.strip()} or set(expected)
        run.report['requestedRoles'] = sorted(wanted)
        run.report['passed'] = set(run.roles) == wanted and all(r.get('passed') for r in run.roles.values()) and not run.report['errors']
        run.log(summary=run.report['summary'], passed=run.report['passed'], cleanup=run.report['cleanupPassed'], rentalMinutes=run.report['rentalMinutes'])
    return 0 if run.report['passed'] and run.report['cleanupPassed'] else 4


if __name__ == '__main__':
    raise SystemExit(main())
