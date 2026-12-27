"""Prueft die Zugaenge, die ein fleet-up benutzen wuerde. Kein Server, keine GPU, keine Kosten.

Liest `.env` und worker.env, die fleet-env.py aus den GitHub-Secrets gebaut hat. Ausgegeben werden nur
Status und Schluesselart, nie Werte.
"""
import importlib.util
import json
import os
from pathlib import Path
import sys
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[2]


def load(path):
    spec = importlib.util.spec_from_file_location(Path(path).stem.replace('-', '_'), ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def read(path):
    return dict(line.split('=', 1) for line in Path(path).read_text(encoding='utf-8').splitlines() if '=' in line)


def status(url, headers):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=30) as response:
            return response.status
    except urllib.error.HTTPError as exc:
        return exc.code
    except Exception as exc:  # noqa: BLE001 - nur der Fehlertyp, Texte koennen Werte enthalten
        return type(exc).__name__


def supabase(node, name, wanted):
    key = node.get(name, '')
    if not key:
        return 'fehlt'
    if not key.startswith(wanted):
        return 'ALTER Schluessel'
    # Der Server-Schluessel muss die Nutzerverwaltung lesen duerfen, der oeffentliche nur die REST-Schnittstelle.
    path = '/auth/v1/admin/users?per_page=1' if wanted == 'sb_secret_' else '/rest/v1/music_tracks?select=id&limit=1'
    code = status(node.get('SUPABASE_URL', '').rstrip('/') + path, {'apikey': key})
    return 'ok' if code == 200 else f'abgelehnt ({code})'


def check(node, worker, images, probe, get=status):
    bearer = lambda key: {'Authorization': 'Bearer ' + key}
    code = lambda value: 'ok' if value == 200 else f'abgelehnt ({value})'
    return {
        'SUPABASE_SECRET': supabase(node, 'SUPABASE_SERVICE_ROLE', 'sb_secret_'),
        'SUPABASE_PUBLISHABLE': supabase(node, 'SUPABASE_ANON_PUB', 'sb_publishable_'),
        'VAST_API_KEY': code(get('https://console.vast.ai/api/v0/users/current/', bearer(worker['VAST_API_KEY']))) if worker.get('VAST_API_KEY') else 'fehlt',
        'HETZNER_PRODUCTION_TOKEN': code(get('https://api.hetzner.cloud/v1/servers', bearer(os.environ.get('HETZNER_PRODUCTION_TOKEN', '')))),
        'GHCR_PASSWORD': 'ok' if (report := probe(worker.get('GHCR_USERNAME', ''), worker.get('GHCR_PASSWORD', ''), images)).get('allEightImagesReadable')
                         else 'abgelehnt (' + str(report.get('failureCode') or report.get('tokenHttpStatus') or sorted(set(report['manifests'].values()))) + ')',
    }


def main():
    worker_path = load('scripts/production/fleet-env.py').lifecycle_path()
    result = check(read('.env'), read(worker_path) if worker_path.exists() else {},
                   json.loads((ROOT / 'deploy/vast/images.json').read_text()), load('scripts/ghcr-registry-probe.py').probe)
    print(json.dumps(result, indent=2, ensure_ascii=False))
    return 0 if set(result.values()) == {'ok'} else 1


if __name__ == '__main__':
    sys.exit(main())
