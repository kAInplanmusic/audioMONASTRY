"""Nachweise an der laufenden Flotte, die bisher Handarbeit waren (Betriebs-Restpunkte aus TODO.md):

  upload   hochgeladene Datei und ihr Bibliothekseintrag ueberleben einen Neustart der App; danach wieder entfernt
  offsite  Tagessicherung auf app-1 mit Pflicht zur Off-Site-Kopie, zurueckgeladen mit gleichem SHA-256
  www      www-Adresse leitet auf die Hauptadresse
  alarm    echter Host-Alarm: edge-1 unter Vollast, Prometheus meldet ihn, die App nimmt die Zustellung an

Startet die App einmal neu (nur in der Generalprobe nutzen). Ausgegeben werden nur Status, nie Schluessel oder Inhalte.
"""
import hashlib
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
import wave

BASE = 'https://audiomonastry.de'
WWW = 'https://www.audiomonastry.de/login'
MEDIA = '/api/media/r2/'
ALERT = 'NodeHighCpu'          # 5 min Mittel > 90 %, 10 min lang (scripts/hetzner/prometheus-alerts.yml)
ALARM_WAIT_SECONDS = 20 * 60
LOAD_UNIT = 'audiomonastry-alarm-proof'
# Endet von selbst, auch wenn dieser Lauf abbricht.
LOAD_START = (f'systemd-run --quiet --collect --unit={LOAD_UNIT} --property=RuntimeMaxSec={ALARM_WAIT_SECONDS + 120} --property=Nice=19 '
              "bash -c 'for i in $(seq $(nproc)); do while :; do :; done & done; wait'")
OFFSITE = r'''set -euo pipefail
cd /opt/audiomonastry
echo "WEG=$(set -a; . ./.env; set +a; bash scripts/r2-backup-run.sh --check)"
REQUIRE_OFFSITE=1 bash scripts/hetzner/systemd/backup-run.sh >/tmp/server-proof-backup.log 2>&1 || { echo "RC=$?"; exit 1; }
set -a; . ./.env; set +a
file="$(ls -t /var/backups/audiomonastry/audiomonastry_*.tar.gz | head -1)"
work="$(mktemp -d)"; trap 'rm -rf "$work"' EXIT
bash scripts/r2-backup-run.sh restore "backups/$(basename "$file")" "$work/copy.tar.gz" >/dev/null
echo "LOKAL=$(sha256sum "$file" | cut -d' ' -f1)"
echo "KOPIE=$(sha256sum "$work/copy.tar.gz" | cut -d' ' -f1)"
'''
# Entfernt genau den eigenen Eintrag; Zugang aus der Umgebung des Containers.
FORGET = r'''docker exec audiomonastry node -e '
const id = process.argv[1], base = process.env.SUPABASE_URL || process.env.SB_URL, key = process.env.SB_SERVICE_ROLE || process.env.SUPABASE_SERVICE_ROLE;
const del = (table, column) => fetch(`${base}/rest/v1/${table}?${column}=eq.${encodeURIComponent(id)}`, { method: "DELETE", headers: { apikey: key, Authorization: `Bearer ${key}` } });
(async () => { for (const [t, c] of [["sample_tags", "sample_id"], ["samples", "id"]]) { const r = await del(t, c); if (!r.ok) { console.log(t, r.status); process.exit(1); } } })();
' '''


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args):
        return None


def http(url, token=None, data=None, headers=None):
    """(Status, Koerper, Location) – folgt keiner Weiterleitung."""
    head = {**({'Authorization': 'Bearer ' + token} if token else {}), **(headers or {})}
    try:
        with urllib.request.build_opener(NoRedirect).open(urllib.request.Request(url, data=data, headers=head), timeout=60) as response:
            return response.status, response.read(), ''
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(2000), exc.headers.get('Location') or ''
    except OSError as exc:
        return 0, type(exc).__name__.encode(), ''


def ssh(ip, script):
    # Als Funktion mit leerer Eingabe: sonst liest ein Befehl auf dem Knoten den Rest des Skripts weg.
    run = subprocess.run(['ssh', '-i', os.environ['DEPLOY_SSH_KEY'], '-o', 'StrictHostKeyChecking=accept-new', '-o', 'BatchMode=yes',
                          '-o', 'ConnectTimeout=15', 'root@' + ip, 'bash -s'], input='main() {\n' + script + '\n}\nmain </dev/null\n', capture_output=True, text=True, timeout=900)
    return run.returncode, run.stdout


def tone():
    """Eine Sekunde leiser Ton; die Laenge der Datei ist immer gleich."""
    out = io.BytesIO()
    with wave.open(out, 'wb') as target:
        target.setnchannels(1)
        target.setsampwidth(2)
        target.setframerate(48000)
        target.writeframes(b''.join(struct.pack('<h', int(3000 * math.sin(2 * math.pi * 440 * n / 48000))) for n in range(48000)))
    return out.getvalue()


def multipart(raw):
    mark = uuid.uuid4().hex
    body = (f'--{mark}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nsample\r\n--{mark}\r\nContent-Disposition: form-data; '
            f'name="file"; filename="serverprobe.wav"\r\nContent-Type: audio/wav\r\n\r\n').encode() + raw + f'\r\n--{mark}--\r\n'.encode()
    return body, {'Content-Type': 'multipart/form-data; boundary=' + mark}


def upload_proof(run, ip, token, fetch, forget_file, sleep):
    raw = tone()
    body, headers = multipart(raw)
    status, answer, _ = fetch(BASE + '/api/upload/sample', token, body, headers)
    if status != 200:
        return {'ok': False, 'upload': status}
    sample = json.loads(answer)['sample']
    ident, url = str(sample['id']), str(sample['url'])
    if not re.fullmatch(r'[a-z]+-[a-z0-9]+-[a-z0-9]+', ident) or not url.startswith('/api/media/'):
        return {'ok': False, 'upload': 'unerwartete Antwort'}

    def state():
        code, data, _ = fetch(BASE + url, token)
        listed = fetch(BASE + '/api/library', token)
        return {'datei': code == 200 and hashlib.sha256(data).digest() == hashlib.sha256(raw).digest(),
                'eintrag': listed[0] == 200 and ident.encode() in listed[1]}
    result = {}
    try:
        result['vorher'] = state()
        code, _ = run(ip, 'docker restart audiomonastry >/dev/null')
        result['neustart'] = code == 0
        for _ in range(60):
            sleep(3)
            if fetch(BASE + '/api/health')[0] == 200:
                break
        result['nachher'] = state()
    finally:
        code, _ = run(ip, FORGET + ident + '\n')
        try:
            result['entfernt'] = code == 0 and (not url.startswith(MEDIA) or forget_file(url[len(MEDIA):]))
        except Exception as exc:  # noqa: BLE001 - nur der Fehlertyp
            result['entfernt'] = type(exc).__name__
    result['ok'] = result['neustart'] and all(result['nachher'].values()) and result['entfernt'] is True
    return result


def offsite_proof(run, ip):
    code, out = run(ip, OFFSITE)
    values = dict(line.split('=', 1) for line in out.splitlines() if re.match(r'(WEG|RC|LOKAL|KOPIE)=', line))
    same = bool(re.fullmatch(r'[0-9a-f]{64}', values.get('LOKAL', ''))) and values.get('LOKAL') == values.get('KOPIE')
    return {'ok': code == 0 and same, 'weg': values.get('WEG', '-'), 'gleicheDatei': same}


def www_proof(fetch):
    status, _, location = fetch(WWW)
    return {'ok': status in (301, 308) and location == BASE + '/login', 'status': status}


def alarm_state(run, ip):
    """(Zustand der Regel, angenommene Zustellungen, abgelehnte Zustellungen, Ziele mit up=0)"""
    code, out = run(ip, 'q() { docker exec "$1" wget -qO- "$2"; echo; }\n'
                        'q audiomonastry-prometheus http://localhost:9090/api/v1/alerts\n'
                        'q audiomonastry-prometheus "http://localhost:9090/api/v1/query?query=up==0"\n'
                        'q audiomonastry-alertmanager http://localhost:9093/metrics\n')
    lines = [line for line in out.splitlines() if line.strip()]
    if code != 0 or len(lines) < 3:
        return 'nicht lesbar', 0, 0, []
    state = next((a['state'] for a in json.loads(lines[0])['data']['alerts'] if a['labels'].get('alertname') == ALERT), 'ruhig')
    down = sorted({row['metric'].get('job', '?') for row in json.loads(lines[1])['data']['result']})

    def total(name):
        return int(sum(float(line.rsplit(' ', 1)[1]) for line in lines[2:] if line.startswith(name + '{') and 'webhook' in line))
    failed = total('alertmanager_notifications_failed_total')
    return state, total('alertmanager_notifications_total') - failed, failed, down


def alarm_proof(run, ip, sleep, before):
    waited, state, down = 0, 'ruhig', []
    accepted = failed = 0
    while waited < ALARM_WAIT_SECONDS:
        state, accepted, failed, down = alarm_state(run, ip)
        if state == 'firing' and (accepted > before[1] or failed > before[2]):
            break
        sleep(30)
        waited += 30
    run(ip, f'systemctl stop {LOAD_UNIT} 2>/dev/null || true')
    return {'ok': state == 'firing' and accepted > before[1], 'regel': state, 'angenommen': accepted - before[1],
            'abgelehnt': failed - before[2], 'zieleOhneAntwort': down}


def main(ips, token, run=ssh, fetch=http, forget_file=None, sleep=time.sleep):
    if forget_file is None:
        provider = json.loads(os.environ.get('AUDIO_PROD_PROVIDER_ENV') or '{}')
        config = {'updates': {**provider, **load('fleet-env').own_r2_values()}}

        def forget_file(key):
            if not key.startswith('uploads/'):
                return False
            load('bootstrap').s3_request(config, 'DELETE', key)
            return True
    before = alarm_state(run, ips['edge'])
    started = run(ips['edge'], LOAD_START)[0] == 0      # zuerst: die Regel braucht gut 10 min, der Rest laeuft waehrenddessen
    report = {}
    for name, proof in (('www', lambda: www_proof(fetch)),
                        ('upload', lambda: upload_proof(run, ips['app'], token, fetch, forget_file, sleep)),
                        ('offsite', lambda: offsite_proof(run, ips['app'])),
                        ('alarm', lambda: alarm_proof(run, ips['edge'], sleep, before) if started else {'ok': False, 'regel': 'Last nicht gestartet'})):
        try:
            report[name] = proof()
        except Exception as exc:  # noqa: BLE001 - ein Fehler verhindert keinen anderen Befund
            report[name] = {'ok': False, 'fehler': type(exc).__name__}
        print(json.dumps({name: report[name]}, ensure_ascii=False), flush=True)
    return 0 if all(item['ok'] for item in report.values()) else 1


if __name__ == '__main__':
    found = {s['name']: s['public_net']['ipv4']['ip'] for s in load('fleet-wake').call('GET', 'servers?per_page=50')['servers'] if s['status'] == 'running'}
    wanted = {role: found.get(f'audiomonastry-{role}-1') for role in ('app', 'edge')}
    if not all(wanted.values()):
        raise SystemExit('app-1 und edge-1 muessen laufen')
    sys.exit(main(wanted, os.environ['STUDIO_ACCESS_TOKEN'].strip()))
