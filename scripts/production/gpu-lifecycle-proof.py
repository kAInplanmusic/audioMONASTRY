"""Nachweis des scharfen GPU-Waechters an der laufenden Flotte (kostet Geld: alle acht Rollen, hoechstens MAX_MINUTES).

  miete     alle acht Rollen ueber edge-1 mieten; die App lernt die Adressen vom Waechter, ohne Neustart
  ausfall   eine Dauer-Rolle loeschen; der Waechter mietet Ersatz und die App nutzt die neue Adresse
  pause     eine Abruf-Rolle geht im Leerlauf in Pause
  wecken    ein echter Auftrag weckt sie wieder
  ruhe      keine andere Rolle wurde dabei ausgetauscht
  neustart  der App-Container lief ueber alle Schritte durch

Der Vast-Schluessel bleibt auf edge-1. Ausgegeben werden nur Status und Zeiten, nie Schluessel, Adressen oder Inhalte.
Mit TARGET_ROLE=button (Workflow: target=button) wird stattdessen nur der Startknopf der App geprueft: starten, benutzen, ausschalten.
`--cleanup` loescht nur noch alle GPUs dieser Flotte.
"""
import base64
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import wave

ROOT = Path(__file__).resolve().parents[2]
BASE = 'https://audiomonastry.de'
STATE = '/var/lib/audiomonastry-lifecycle'
SERVICE = 'audiomonastry-vast-lifecycle'
RENT = 'audiomonastry-gpu-proof'
MAX_MINUTES = 60          # ab der ersten Miete; danach wird geloescht, egal wie weit der Nachweis ist
IDLE_MS = 240_000         # Leerlaufgrenze nur fuer diesen Lauf (Betrieb: 15 min)
PAUSED, FAILED = 'voice', 'ears'
APP_VALUES = {'AI_GPU_PROVIDER': 'vast', 'AI_FLEET_MODE': 'pods', 'AI_MAX_AI_EUR_PER_HOUR': '10', 'AI_MAX_FLEET_EUR_PER_HOUR': '10',
              'AI_POD_AUTOSTOP_IDLE_MS': str(IDLE_MS)}
# Gleiche Umgebung wie der Waechter, ohne die Datei in einer Shell auszuwerten; der Python-Text kommt ueber die Eingabe.
AS_WORKER = (f'systemd-run --quiet --wait --pipe --property=EnvironmentFile=/etc/audiomonastry-lifecycle/worker.env --setenv=VAST_STATE_DIR={STATE} '
             '--setenv=PYTHONDONTWRITEBYTECODE=1 --property=WorkingDirectory=/opt/audiomonastry python3 -')
LOAD_VAST = "import importlib.util, json, subprocess, sys, time\nspec = importlib.util.spec_from_file_location('vp', 'scripts/vast-pods.py'); vp = importlib.util.module_from_spec(spec); spec.loader.exec_module(vp)\n"
# `up` laeuft als eigener Dienst weiter, auch wenn die Verbindung abreisst. Neuer Versuch nur, solange nichts gemietet wurde.
RENT_START = rf'''systemctl stop {SERVICE}
cat > {STATE}/proof-up.sh <<'UP'
for n in 1 2 3 4 5 6; do
  python3 scripts/gpu-pods.py up --yes && exit 0
  python3 -c "import json;raise SystemExit(json.load(open('{STATE}/state.json')).get('allocationsEverCreated',0)>0)" 2>/dev/null || [ ! -e {STATE}/state.json ] || exit 1
  sleep 90
done
exit 1
UP
systemctl reset-failed {RENT} 2>/dev/null
systemd-run --quiet --unit={RENT} --property=EnvironmentFile=/etc/audiomonastry-lifecycle/worker.env --setenv=VAST_STATE_DIR={STATE} \
  --setenv=PYTHONDONTWRITEBYTECODE=1 --property=WorkingDirectory=/opt/audiomonastry --property=RuntimeMaxSec={45 * 60} \
  --property=RemainAfterExit=yes bash {STATE}/proof-up.sh
'''
SNAPSHOT = rf'''python3 - <<'PY'
import json, subprocess
def read(name):
    try:
        return json.load(open('{STATE}/' + name))
    except (OSError, ValueError):
        return {{}}
state, worker = read('state.json'), read('lifecycle-worker.json')
unit = lambda name, key: subprocess.run(['systemctl', 'show', name, '-p', key, '--value'], capture_output=True, text=True).stdout.strip()
print(json.dumps({{'promoted': bool(state.get('promoted')), 'failedRoles': {{r: v.get('reason') for r, v in state.get('failedRoles', {{}}).items()}},
    'instances': {{r: {{k: i.get(k) for k in ('id', 'readyAt', 'rentedAt')}} for r, i in state.get('instances', {{}}).items()}},
    'ready': sorted(state.get('readyAtSeconds', {{}})), 'stopped': sorted(state.get('stoppedRoles', {{}})),
    'paused': sorted(worker.get('idleStops', {{}})), 'lost': sorted(worker.get('lostPaused', {{}})), 'resumed': sorted(worker.get('resumed', {{}})),
    'rent': unit('{RENT}', 'SubState'), 'rentResult': unit('{RENT}', 'Result'), 'service': unit('{SERVICE}', 'ActiveState')}}))
PY
'''
DESTROY = AS_WORKER + f" {FAILED} <<'PY'\n" + LOAD_VAST + f'''item = json.load(open('{STATE}/state.json'))['instances'][sys.argv[1]]
live = {{str(x['id']): x for x in vp.instances()}}[str(item['id'])]
if live['label'] != item['label'] or not item['label'].startswith(vp.PREFIX):
    raise SystemExit('fremde Instanz')
vp.destroy(item['id'])
PY
'''
CLEANUP = f'systemctl stop {RENT} {SERVICE} 2>/dev/null\n' + AS_WORKER + " <<'PY'\n" + LOAD_VAST + '''for _ in range(6):
    subprocess.run([sys.executable, 'scripts/gpu-pods.py', 'down', '--yes'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        if not any(str(x.get('label', '')).startswith(vp.PREFIX) for x in vp.instances()):
            raise SystemExit(0)
    except RuntimeError:
        pass
    time.sleep(15)
raise SystemExit(1)
PY
'''
COUNT = AS_WORKER + " <<'PY'\n" + LOAD_VAST + '''print(sum(str(x.get('label', '')).startswith(vp.PREFIX) for x in vp.instances()))
PY
'''
COMPOSE = '''OVL=""; [ -f docker-compose.media.yml ] && [ -n "$(ls -A media 2>/dev/null)" ] && OVL="-f docker-compose.media.yml"
COMPOSE_PROJECT_NAME=audiomonastry docker compose -f docker-compose.hetzner.yml $OVL up -d --no-build --no-deps --force-recreate audiomonastry >/dev/null 2>&1
'''


SONG_FILE = Path('song-probe.wav')
SONG = {   # Wunsch des Betreibers 2026-12-31: schneller, abenteuerlicher Bluegrass; eigener Text
    'style': 'progressive bluegrass, country, fast flatpicked acoustic guitar, banjo rolls, fiddle, mandolin chop, upright bass, '
             'energetic male tenor lead vocal, high lonesome harmonies, adventurous jam, live acoustic band, 155 bpm',
    'lyrics': """[intro]

[verse]
Packed my guitar and a pocket full of rain
Caught the morning ridge on a runaway train
River down below me, thunder up ahead
I'd rather chase the lightning than lie awake in bed

[chorus]
Oh, run, mountain, run, I'm already gone
Boots on the gravel till the breaking of the dawn
If the road don't end then I won't ask why
Just a wild old fiddle and a wide open sky

[solo]

[verse]
Bridge washed away by the old county line
Swam that muddy water with a banjo keeping time
Wolves on the hillside, moon hanging low
They sang me the harmony and showed me where to go

[chorus]
Oh, run, mountain, run, I'm already gone
Boots on the gravel till the breaking of the dawn
If the road don't end then I won't ask why
Just a wild old fiddle and a wide open sky

[outro]
""", 'planning': 'full', 'maxSemanticTokens': 5500}


def find_audio(value):
    """Erstes `audioBase64` irgendwo in der Antwort."""
    if isinstance(value, dict):
        if isinstance(value.get('audioBase64'), str):
            return value['audioBase64']
        value = list(value.values())
    if isinstance(value, list):
        return next((hit for hit in map(find_audio, value) if hit), None)
    return None


class Failed(Exception):
    pass


def ssh(ip, script, stdin=None, timeout=300):
    """(Code, Ausgabe). `stdin` = Bytes fuer den Befehl, sonst laeuft `script` als Skript."""
    command = ['ssh', '-i', os.environ['DEPLOY_SSH_KEY'], '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', 'root@' + ip]
    body = stdin if stdin is not None else ('main() {\n' + script + '\n}\nmain </dev/null\n').encode()
    try:
        run = subprocess.run(command + ([script] if stdin is not None else ['bash -s']), input=body, capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return 124, ''
    return run.returncode, run.stdout.decode('utf-8', 'replace')


def http(path, token, payload=None, timeout=60):
    """(Status, Inhaltstyp, Koerper); 0 = keine Antwort."""
    headers = {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'}
    data = None if payload is None else json.dumps(payload).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(BASE + path, data=data, headers=headers), timeout=timeout) as response:
            return response.status, response.headers.get('Content-Type', ''), response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.headers.get('Content-Type', ''), exc.read(2000)
    except OSError as exc:
        return 0, '', type(exc).__name__.encode()


def clicks(seconds=7, bpm=120, rate=22050):
    out = io.BytesIO()
    with wave.open(out, 'wb') as target:
        target.setnchannels(1)
        target.setsampwidth(2)
        target.setframerate(rate)
        step = int(rate * 60 / bpm)
        target.writeframes(b''.join(struct.pack('<h', int(20000 * math.exp(-(n % step) / 400) * math.sin(2 * math.pi * 180 * n / rate)))
                                    for n in range(rate * seconds)))
    return base64.b64encode(out.getvalue()).decode()


class Proof:
    def __init__(self, ips, token, run=ssh, fetch=http, sleep=time.sleep, clock=time.time):
        self.ips, self.token, self.run, self.fetch, self.sleep, self.clock = ips, token, run, fetch, sleep, clock
        self.started = None
        self.report = {}

    def log(self, **values):
        minute = None if self.started is None else round((self.clock() - self.started) / 60, 1)
        print(json.dumps({'min': minute, **values}, ensure_ascii=False), flush=True)

    def need(self, ok, message):
        if not ok:
            raise Failed(message)

    def edge(self, script, what, **kw):
        code, out = self.run(self.ips['edge'], script, **kw)
        self.need(code == 0, what + ' (edge-1, Code %s)' % code)
        return out

    def snapshot(self):
        for _ in range(4):                                   # ein Verbindungsaussetzer beendet keinen bezahlten Lauf
            code, out = self.run(self.ips['edge'], SNAPSHOT, timeout=60)
            if code == 0 and out.strip():
                return json.loads(out.strip().splitlines()[-1])
            self.sleep(10)
        raise Failed('Zustand auf edge-1 nicht lesbar')

    def status(self):
        code, _, body = self.fetch('/api/ai/fleet/status', self.token)
        return json.loads(body) if code == 200 else {}

    def wait(self, what, minutes, probe):
        """Wartet auf `probe(snapshot, status)`; haelt die App dabei als benutzt (sonst raeumt der Leerlauf-Abbau alles weg)."""
        end = self.clock() + minutes * 60
        last = None
        while True:
            self.need(self.started is None or self.clock() - self.started < MAX_MINUTES * 60, what + ': Zeitgrenze des ganzen Laufs')
            self.fetch('/api/library', self.token)
            snap, status = self.snapshot(), self.status()
            view = {'bereit': snap['ready'], 'pausiert': snap['paused'], 'gescheitert': sorted(snap['failedRoles'])}
            if view != last:
                last = view
                self.log(warte=what, **view)
            result = probe(snap, status)
            if result:
                return result
            self.need(self.clock() < end, what + ': nicht innerhalb von %d min' % minutes)
            self.sleep(15)

    def container(self):
        code, out = self.run(self.ips['app'], "docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' audiomonastry")
        self.need(code == 0 and out.strip(), 'App-Container nicht lesbar')
        return out.strip()

    # --- Schritte ---------------------------------------------------------------------------------------------------
    def prepare(self):
        unit = self.edge(f'grep -c -- "worker.py --apply" /etc/systemd/system/{SERVICE}.service || true', 'Waechter fehlt')
        self.need(unit.strip() == '1', 'Der Waechter laeuft nur im Trockenlauf (Repo-Variable LIFECYCLE_APPLY=1, dann fleet-up)')
        archive = subprocess.run(['git', 'archive', '--format=tar', 'HEAD', 'scripts'], cwd=ROOT, capture_output=True, check=True).stdout
        self.edge('tar -x -C /opt/audiomonastry --no-same-owner', 'Skripte nicht uebertragen', stdin=archive)
        code, out = self.run(self.ips['edge'], 'bash /opt/audiomonastry/scripts/hetzner/install-vast-lifecycle-worker.sh --apply 2>&1 | grep -E "FEHLER|installiert|unvoll"; '
                             'exit ${PIPESTATUS[0]}')
        self.log(waechter=out.strip().splitlines()[-3:])
        self.need(code == 0, 'Einrichtung des Waechters unvollstaendig')
        pod_token = self.edge("grep '^AI_POD_TOKEN=' /etc/audiomonastry-lifecycle/worker.env", 'Pod-Zugang fehlt').strip()
        values = '\n'.join([pod_token] + [f'{k}={v}' for k, v in APP_VALUES.items()]) + '\n'
        names = '|'.join(['AI_POD_TOKEN', *APP_VALUES])
        code, _ = self.run(self.ips['app'], f"cd /opt/audiomonastry && umask 077 && cat > /tmp/gpu.env && {{ grep -vE '^({names})=' .env; cat /tmp/gpu.env; }} > .env.tmp "
                           '&& mv .env.tmp .env && rm -f /tmp/gpu.env', stdin=values.encode())
        self.need(code == 0, 'App-Werte nicht gesetzt')
        code, _ = self.run(self.ips['app'], 'cd /opt/audiomonastry\n' + COMPOSE)
        self.need(code == 0, 'App-Neustart fehlgeschlagen')
        for _ in range(60):
            if self.fetch('/api/health', self.token, timeout=10)[0] == 200:
                break
            self.sleep(3)
        self.before = self.container()

    def rent(self):
        self.edge(RENT_START, 'Miete nicht gestartet')
        self.started = self.clock()

        def rented(snap, _):
            self.need(snap['rent'] == 'running' or snap['promoted'], 'Miete gescheitert: ' + str(snap['rentResult']))
            return snap if snap['promoted'] and snap['rent'] != 'running' else None
        snap = self.wait('miete', 38, rented)
        self.need(PAUSED in snap['instances'] and FAILED in snap['instances'], 'Testrollen fehlen: ' + ', '.join(sorted(snap['failedRoles'])))
        self.edge(f'systemctl stop {RENT}; systemctl start {SERVICE}', 'Waechter nicht gestartet')
        self.rented = {role: item['id'] for role, item in snap['instances'].items()}
        roles = set(self.rented)
        self.wait('adressen', 6, lambda _s, status: roles <= set(status.get('podEndpoints') or {}))
        self.report['miete'] = {'ok': True, 'minuten': round((self.clock() - self.started) / 60, 1), 'rollen': len(roles), 'beimStartGescheitert': snap['failedRoles']}

    def switch_on(self):
        def on(*_):
            code, _, body = self.fetch('/api/ai/mode', self.token, {'mode': 'on-no-visuals', 'source': 'gpu-proof'})
            return code == 200 and json.loads(body).get('mode') == 'on-no-visuals'
        self.wait('einschalten', 4, on)
        code = self.fetch('/api/ai/fleet/wake', self.token, {}, timeout=300)[0]       # wie beim Betreten des Studios
        self.log(wecken=code)
        self.need(self.speak()[0], 'voice antwortet nicht')
        self.need(self.beats()[0], 'ears antwortet nicht')

    def speak(self):
        begin = self.clock()
        code, kind, body = self.fetch('/api/voice/tts', self.token, {'text': 'Willkommen im Studio, es ist %d Uhr.' % (int(begin) % 24), 'language': 'German'}, timeout=600)
        ok = code == 200 and len(body) > 20_000
        return ok, round(self.clock() - begin), code

    def beats(self):
        code, _, body = self.fetch('/api/ai/orchestrate', self.token, {'userId': 'gpu-proof', 'task': 'audio.analyze', 'model': 'beat-this', 'input': {'audioBase64': clicks()}}, timeout=300)
        return code == 200 and json.loads(body).get('provider') not in (None, 'local'), code

    def break_role(self):
        self.old_id = self.snapshot()['instances'][FAILED]['id']
        self.old_print = self.status()['podEndpoints'][FAILED]
        self.edge(DESTROY, 'Testausfall nicht ausgeloest')
        self.broken = self.clock()
        self.log(ausfall=FAILED)

    def pause_and_wake(self):
        self.wait('pause', 14, lambda snap, _: PAUSED in snap['paused'] and PAUSED in snap['stopped'])
        self.report['pause'] = {'ok': True, 'pausiert': self.snapshot()['paused']}
        self.log(pausiert=PAUSED)
        self.sleep(75)                                       # die App gleicht ihren Stand einmal je Minute ab
        ok, seconds, code = self.speak()
        result = {'ersterAuftrag': ok, 'sekunden': seconds, 'http': code}
        self.log(**result)
        if not ok:                                           # z. B. Zeitlimit vor der App: die Rolle selbst muss trotzdem kommen
            begin = self.clock()
            self.wait('wecken', 20, lambda *_: self.speak()[0])
            result['danachBereitSekunden'] = seconds + round(self.clock() - begin)
        snap = self.snapshot()
        result['weg'] = 'geweckt' if PAUSED in snap['resumed'] else 'ersetzt'
        self.report['wecken'] = {'ok': True, **result}

    def replaced(self):
        def probe(snap, status):
            item = snap['instances'].get(FAILED) or {}
            health = ((status.get('podHealth') or {}).get('roles') or {}).get(FAILED) or {}
            fresh = (status.get('podEndpoints') or {}).get(FAILED)
            if item.get('id') in (None, self.old_id) or not item.get('readyAt') or fresh in (None, self.old_print) or not health.get('inRotation'):
                return None
            return item
        item = self.wait('ersatz', 30, probe)
        ok, code = self.beats()
        self.report['ausfall'] = {'ok': ok, 'http': code, 'ersatzGemietetNachMin': round((item['rentedAt'] - self.broken) / 60, 1),
                                  'bereitNachMin': round((item['readyAt'] - self.broken) / 60, 1)}

    def cleanup(self):
        code, _ = self.run(self.ips['edge'], CLEANUP, timeout=600)
        self.report['geloescht'] = {'ok': code == 0}
        self.log(gpusGeloescht=code == 0)

    STEPS = 7

    def steps(self):
        self.prepare()
        self.rent()
        self.switch_on()
        self.break_role()
        self.pause_and_wake()
        self.replaced()
        now = self.snapshot()['instances']
        swapped = sorted(role for role, ident in self.rented.items() if role not in (FAILED, PAUSED) and (now.get(role) or {}).get('id') != ident)
        self.report['ruhe'] = {'ok': not swapped, 'ungeplantGetauscht': swapped}
        self.report['neustart'] = {'ok': self.container() == self.before}

    def main(self):
        try:
            self.steps()
        except Exception as exc:  # noqa: BLE001 - nur eigene Texte ausgeben, sonst den Fehlertyp
            self.report['abbruch'] = {'ok': False, 'grund': str(exc) if isinstance(exc, Failed) else type(exc).__name__}
            _, out = self.run(self.ips['edge'], f"journalctl -u {SERVICE} -u {RENT} -n 60 --no-pager -o cat | grep -vE 'https?://|KEY|TOKEN|PASSWORD'")
            print(out, flush=True)
        finally:
            self.cleanup()
        print(json.dumps(self.report, ensure_ascii=False, indent=1), flush=True)
        return 0 if len(self.report) == self.STEPS and all(item['ok'] for item in self.report.values()) else 1


class ButtonProof(Proof):
    """Startknopf an der unveraenderten Installation: kein Eingriff in App oder Waechter ausser den beiden Knopfdruecken."""
    STEPS = 7

    def power(self):
        code, _, body = self.fetch('/api/ai/fleet/power', self.token)
        return json.loads(body) if code == 200 else {}

    def press(self, action):
        code, _, body = self.fetch('/api/ai/fleet/power', self.token, {'action': action})
        self.need(code == 200, 'Knopf %s abgelehnt: %s' % (action, json.loads(body).get('error') if body[:1] == b'{' else code))

    def reach(self, phase, minutes):
        last = []

        def probe(*_):
            view = self.power()
            now = [view.get(k) for k in ('phase', 'ready', 'total', 'message')]
            if now != last:
                last[:] = now
                self.log(knopf=now)
            self.need(phase == 'off' or view.get('phase') != 'failed', 'Start gescheitert: ' + str(view.get('message')))
            return view if view.get('phase') == phase else None
        return self.wait('knopf ' + phase, minutes, probe)

    def song(self):
        """Ein ganzer Song auf der Song-Karte; laeuft neben der Beobachtung, damit er keine Mietzeit extra kostet."""
        begin = self.clock()
        self.report['song'] = {'ok': False}
        try:
            code, _, body = self.fetch('/api/ai/orchestrate', self.token, {'userId': 'gpu-proof', 'task': 'song', 'model': 'yue2-3b', 'input': SONG}, timeout=1260)
            self.report['song']['http'] = code
            audio = base64.b64decode(find_audio(json.loads(body)) or '') if code == 200 else b''
            SONG_FILE.write_bytes(audio)
            self.report['song'] = {'ok': len(audio) > 1_000_000, 'http': code, 'megabyte': round(len(audio) / 1e6, 1), 'sekunden': round(self.clock() - begin)}
        except Exception as exc:  # noqa: BLE001 - der Song darf den Nachweis nie abbrechen
            self.report['song']['grund'] = type(exc).__name__
        self.log(song=self.report['song'])

    def mode(self):
        code, _, body = self.fetch('/api/ai/mode', self.token)
        return json.loads(body).get('mode') if code == 200 else None

    def steps(self):
        unit = self.edge(f'grep -c -- "worker.py --apply" /etc/systemd/system/{SERVICE}.service || true', 'Waechter fehlt')
        self.need(unit.strip() == '1', 'Der Waechter laeuft nur im Trockenlauf (Repo-Variable LIFECYCLE_APPLY=1, dann fleet-up)')
        self.reach('off', 6)
        before = self.container()
        self.started = self.clock()
        self.press('start')
        view = self.reach('running', 50)
        self.report['start'] = {'ok': view['ready'] == view['total'], 'minuten': round((self.clock() - self.started) / 60, 1), 'karten': view['total']}
        running = self.clock()
        rented = {role: item['id'] for role, item in self.snapshot()['instances'].items()}
        self.report['kiAn'] = {'ok': self.mode() == 'on-no-visuals'}
        self.wait('auftraege', 5, lambda *_: self.speak()[0] and self.beats()[0])
        self.report['auftraege'] = {'ok': True}
        singer = threading.Thread(target=self.song, daemon=True)
        singer.start()
        self.wait('ruhe', 7, lambda *_: self.clock() - running > 330)      # laenger als Ausfallerkennung plus Wartezeit des Waechters
        now = self.snapshot()['instances']
        swapped = sorted(role for role, ident in rented.items() if (now.get(role) or {}).get('id') != ident)
        self.report['ruhe'] = {'ok': not swapped, 'ungeplantGetauscht': swapped}
        self.wait('song', 22, lambda *_: not singer.is_alive())
        self.press('stop')
        self.reach('off', 8)
        left = self.edge(COUNT, 'Vast-Bestand nicht lesbar').strip().splitlines()[-1]
        self.report['aus'] = {'ok': left == '0' and self.mode() == 'pseudo-gpu' and self.container() == before, 'kartenUebrig': left}


def servers():
    spec = importlib.util.spec_from_file_location('fleet_wake', Path(__file__).with_name('fleet-wake.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    found = {s['name']: s['public_net']['ipv4']['ip'] for s in module.call('GET', 'servers?per_page=50')['servers'] if s['status'] == 'running'}
    return {role: found.get(f'audiomonastry-{role}-1') for role in ('app', 'edge')}


if __name__ == '__main__':
    ips = servers()
    if not all(ips.values()):
        raise SystemExit('app-1 und edge-1 muessen laufen')
    proof = (ButtonProof if os.environ.get('TARGET_ROLE') == 'button' else Proof)(ips, os.environ['STUDIO_ACCESS_TOKEN'].strip())
    if '--cleanup' in sys.argv:
        proof.cleanup()
        sys.exit(0 if proof.report['geloescht']['ok'] else 1)
    sys.exit(proof.main())
