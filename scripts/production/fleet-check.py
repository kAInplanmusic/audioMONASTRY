"""Nachkontrolle der laufenden Flotte, nur lesend: Anmeldung, geschuetzte Daten, Cloud-Zustand, beide R2-Zugaenge.

Ausgegeben werden nur Status und Fehlercodes, nie Schluessel oder Inhalte.
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import urllib.error
import urllib.request

R2_KEYS = ('CFS3_ENDPOINT', 'CFS3_BUCKET', 'CFS3_ACCESS_KEY', 'CFS3_SECRET_KEY')


def s3_request(*args, **kwargs):
    spec = importlib.util.spec_from_file_location('bootstrap', Path(__file__).with_name('bootstrap.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.s3_request(*args, **kwargs)


def r2_status(values, request=s3_request):
    """`ok`, wenn R2 den Zugang annimmt. Gelesen wird ein Name, den es nicht gibt (404 = Zugang gueltig)."""
    missing = [key for key in R2_KEYS if not str(values.get(key) or '').strip()]
    if missing:
        return 'fehlt: ' + ','.join(missing)
    try:
        request({'updates': {key: str(values[key]).strip() for key in R2_KEYS}}, 'GET', 'fleet-check/gibt-es-nicht')
    except urllib.error.HTTPError as exc:
        code = re.search(r'<Code>([A-Za-z]{1,40})</Code>', exc.read(2000).decode('utf-8', 'replace'))
        name = code[1] if code else ''
        return 'ok' if exc.code == 404 and name != 'NoSuchBucket' else f'HTTP {exc.code} {name}'.strip()
    except Exception as exc:  # noqa: BLE001 - nur der Fehlertyp, kein Inhalt
        return 'Fehler ' + type(exc).__name__
    return 'ok'


def get(url, token=None):
    headers = {'Accept': 'application/json', **({'Authorization': 'Bearer ' + token} if token else {})}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=20) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, b''


def main(base, env=os.environ, fetch=get, r2=r2_status):
    token = env.get('STUDIO_ACCESS_TOKEN', '').strip()
    provider = json.loads(env.get('AUDIO_PROD_PROVIDER_ENV') or '{}')
    own = {key: env.get(key, '') for key in R2_KEYS}
    report = {
        'libraryOhneZugang': fetch(base + '/api/library')[0],
        'libraryMitZugang': fetch(base + '/api/library', token)[0],
        'r2ProviderBlock': r2(provider),
        'r2EigeneSecrets': r2(own),
        'r2GleicheWerte': {key: str(provider.get(key) or '').strip() == str(own[key]).strip() for key in R2_KEYS},
    }
    status, body = fetch(base + '/api/cloud/health', token)
    cloud = json.loads(body) if status == 200 else {}
    report['supabase'] = str(cloud.get('supabase', f'HTTP {status}'))[:60]
    report['r2App'] = str((cloud.get('r2') or {}).get('state', f'HTTP {status}'))[:60]
    print(json.dumps(report, indent=2), flush=True)
    good = (report['libraryOhneZugang'] == 401 and report['libraryMitZugang'] == 200
            and report['supabase'].startswith('ok') and report['r2App'] == 'ok')
    return 0 if good else 1


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1] if len(sys.argv) > 1 else 'https://audiomonastry.de'))
