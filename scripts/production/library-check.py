"""Prueft alle Titel der Bibliothek: Datei vorhanden, vollstaendig dekodierbar, Laenge. Nur lesend.

Geladen wird direkt aus R2 (belastet das laufende Studio nicht). Das Log ist oeffentlich: ausgegeben
werden nur Pruefsummen der Titel-IDs, nie Namen, Adressen oder Schluessel.
"""
import concurrent.futures
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse

PREFIX = '/api/media/r2/'


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def title_ref(title_id):
    return hashlib.sha256(str(title_id).encode()).hexdigest()[:12]


def object_key(url):
    return urllib.parse.unquote(url[len(PREFIX):]) if str(url).startswith(PREFIX) else None


def decode(data):
    """(Sekunden, Fehlerzahl) – dekodiert die ganze Datei."""
    with tempfile.NamedTemporaryFile(suffix='.audio') as handle:
        handle.write(data)
        handle.flush()
        run = subprocess.run(['ffmpeg', '-v', 'error', '-nostdin', '-stats', '-i', handle.name, '-map', '0:a:0', '-f', 'null', '-'],
                             capture_output=True, text=True, errors='replace', timeout=600)
    times = re.findall(r'time=(\d+):(\d+):([\d.]+)', run.stderr)
    seconds = int(times[-1][0]) * 3600 + int(times[-1][1]) * 60 + float(times[-1][2]) if times else 0.0
    errors = [line for line in run.stderr.replace('\r', '\n').splitlines() if line.strip() and 'time=' not in line]
    return seconds, len(errors) + (0 if run.returncode == 0 else 1)


def check(row, read, probe=decode):
    key = object_key(row.get('url'))
    if not key:
        return {'ref': title_ref(row['id']), 'state': 'adresse'}
    try:
        data = read(key)
    except urllib.error.HTTPError as exc:
        return {'ref': title_ref(row['id']), 'state': f'HTTP {exc.code}'}
    except Exception as exc:  # noqa: BLE001 - nur der Fehlertyp
        return {'ref': title_ref(row['id']), 'state': type(exc).__name__}
    seconds, errors = probe(data)
    return {'ref': title_ref(row['id']), 'state': 'ok' if seconds > 1 else 'nicht dekodierbar', 'sec': round(seconds, 1), 'warn': errors, 'mb': round(len(data) / 1e6, 1)}


def main(base):
    status, body = load('fleet-check').get(base + '/api/library', os.environ.get('STUDIO_ACCESS_TOKEN', '').strip())
    if status != 200:
        raise SystemExit(f'Bibliothek nicht lesbar: HTTP {status}')
    rows = json.loads(body)['music']
    provider = json.loads(os.environ.get('AUDIO_PROD_PROVIDER_ENV') or '{}')
    config = {'updates': {**provider, **load('fleet-env').own_r2_values()}}
    s3 = load('bootstrap').s3_request
    with concurrent.futures.ThreadPoolExecutor(6) as pool:
        results = list(pool.map(lambda row: check(row, lambda key: s3(config, 'GET', key)), rows))
    for item in results:
        print('TITEL ' + json.dumps(item), flush=True)
    bad = [item for item in results if item['state'] != 'ok']
    print(json.dumps({'titel': len(results), 'ok': len(results) - len(bad), 'fehler': len(bad)}), flush=True)
    return 1 if bad else 0


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1] if len(sys.argv) > 1 else 'https://audiomonastry.de'))
