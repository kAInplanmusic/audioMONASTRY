#!/usr/bin/env python3
"""Unabhängiger Toten-Mann-Schalter für die Vast-Instanzen (Betreiber 2026-12-21).

Letzte Sicherung gegen Kostenlauf. Er läuft auf einem EIGENEN Rechner, also weder
auf app-1 noch auf dem Knoten des Lifecycle-Workers, und löscht die GPU-Flotte,
wenn die anderen Wege ausfallen:

  * App nicht erreichbar: `lastContact` älter als die Karenz -> löschen.
  * App erreichbar, aber untätig: der normale Abbau (`fleet-idle-teardown.py`)
    hätte längst laufen müssen. Untätig seit Leerlaufgrenze + Karenz -> löschen.
  * App aktiv: nie löschen.

Kontakt zählt nur, wenn `GET /api/idle-signal` über gültiges TLS mit HTTP 200 und
einem Verdikt `active`/`idle` antwortet. Eine Parkseite, ein 401 oder kaputtes JSON
sind kein Kontakt. Ohne je gesehenen Kontakt läuft die Karenz ab dem Zeitpunkt, an
dem erstmals Instanzen sichtbar waren (Kaltstart).

Warum nicht `vast-pods.py down --yes`: das löscht nur Instanzen aus der lokalen
`state.json` des Rechners, der sie gemietet hat. Auf einem fremden Rechner fände es
nichts und meldete trotzdem Erfolg. Gelöscht wird deshalb nach dem eigenen
Label-Präfix, und das Ergebnis wird am Vast-Inventar bestätigt.

Umgebung: VAST_API_KEY, VAST_APP_URL (https), DEADMAN_SCRAPE_TOKEN (SCRAPE_TOKEN der
App), optional DEADMAN_GRACE_MINUTES, DEADMAN_IDLE_MINUTES, DEADMAN_STATE_FILE,
DEADMAN_ALERT_URL. Ohne `--apply` nur Trockenlauf.

Exit: 0 = nichts zu tun oder gelöscht und bestätigt, 2 = falsch konfiguriert,
3 = Inventar oder Zustand nicht lesbar/schreibbar, 4 = Löschen nicht bestätigt.
"""
import argparse
import importlib.util
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_GRACE_MIN = 45.0
DEFAULT_IDLE_MIN = 30.0
VERDICTS = ('active', 'idle')


def log(message: str, error=False) -> None:
    print(f'[deadman] {message}', file=sys.stderr if error else sys.stdout, flush=True)


def min_grace_minutes() -> float:
    """Untergrenze der Karenz: ein regulärer Kaltstart darf nie abgeschossen werden."""
    policy = json.loads((ROOT / 'deploy/gpu-provider.json').read_text())
    return float(policy['coldStartTargetMinutes']) + float(policy['coldStartGraceMinutes'])


def load_provider():
    spec = importlib.util.spec_from_file_location('deadman_vast', ROOT / 'scripts/vast-pods.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def owned(provider) -> list:
    """Alle Instanzen mit unserem Präfix, auch Hedge- und gestoppte Instanzen (Platte kostet weiter)."""
    return [x for x in provider.instances() if str(x.get('label') or '').startswith(provider.PREFIX)]


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Das Token geht nur an die konfigurierte Adresse."""
    def redirect_request(self, *_args, **_kwargs):
        return None


def probe_app(url: str, token: str, idle_min: float, timeout=15, opener=None):
    """('active'|'idle', untätig seit Sekunden) oder None, wenn kein gültiger Kontakt."""
    target = url.rstrip('/') + '/api/idle-signal?thresholdSec=' + str(int(idle_min * 60))
    request = urllib.request.Request(target, headers={'x-scrape-token': token, 'Accept': 'application/json'})
    try:
        opener = opener or urllib.request.build_opener(_NoRedirect)
        with opener.open(request, timeout=timeout) as response:
            if response.status != 200:
                return None
            data = json.loads(response.read(65536))
        verdict = data.get('verdict')
        if verdict not in VERDICTS:
            return None
        age = data.get('activityAgeSec')
        valid = isinstance(age, (int, float)) and not isinstance(age, bool) and math.isfinite(age) and age >= 0
        return verdict, (float(age) if valid else 0.0)
    except Exception as exc:  # noqa: BLE001 - jeder Fehler heißt: kein Kontakt
        log(f'App-Signal nicht lesbar: {type(exc).__name__}', error=True)
        return None


def decide(state: dict, contact, now: float, grace_s: float, idle_s: float):
    """Reine Entscheidung bei vorhandenen Instanzen -> (löschen, Grund, neuer Zustand)."""
    def past(key):
        value = state.get(key)
        ok = isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0
        return min(float(value), now) if ok else None   # Uhr zurückgestellt: nie in die Zukunft warten

    first_seen = past('instancesSince') or now
    last = past('lastContact')
    new = {'instancesSince': first_seen}
    if contact is not None:
        new['lastContact'] = now
        verdict, idle_for = contact
        if verdict == 'active':
            return False, 'App aktiv', new
        idle_since = past('idleSince') or now
        new['idleSince'] = idle_since
        # Eigene Beobachtung UND Angabe der App müssen beide über der Grenze liegen: sonst
        # würde eine frisch gemietete Flotte neben einer lange untätigen App sofort gelöscht.
        if idle_for >= idle_s + grace_s and now - max(idle_since, first_seen) >= grace_s:
            return True, f'App untätig seit {int(idle_for // 60)} min, regulärer Abbau blieb aus', new
        return False, f'App untätig seit {int(idle_for // 60)} min, Karenz läuft', new
    if last is not None:
        new['lastContact'] = last
    reference = max(first_seen, last or 0)
    silent = now - reference
    if silent >= grace_s:
        return True, f'kein Kontakt zur App seit {int(silent // 60)} min', new
    return False, f'kein Kontakt seit {int(silent // 60)} min, Karenz läuft', new


def sweep(provider, attempts=3, pause=10, sleep=time.sleep) -> int:
    """Alle eigenen Instanzen löschen; Rest laut Inventar (0 = bestätigt leer)."""
    left = -1
    for attempt in range(attempts):
        if attempt:
            sleep(pause)
        try:
            for item in owned(provider):
                try:
                    provider.destroy(item['id'])
                except Exception as exc:  # noqa: BLE001 - eine Instanz darf die übrigen nicht blockieren
                    log(f'Löschen von {item.get("label")} fehlgeschlagen: {type(exc).__name__}', error=True)
            left = len(owned(provider))
        except Exception as exc:  # noqa: BLE001
            log(f'Vast-Inventar nicht lesbar: {type(exc).__name__}', error=True)
            left = -1
        if left == 0:
            return 0
    return left


def read_state(path: Path) -> dict:
    try:
        data = json.loads(path.read_text())
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def write_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_suffix('.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as handle:
        json.dump(state, handle)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)


def alert(message: str) -> None:
    """Optionaler Webhook (JSON `text`); ein Fehler hält das Löschen nie auf."""
    url = os.environ.get('DEADMAN_ALERT_URL', '').strip()
    if not url:
        return
    try:
        request = urllib.request.Request(url, method='POST', headers={'Content-Type': 'application/json'},
                                         data=json.dumps({'text': 'audioMONASTRY Notabschaltung: ' + message}).encode())
        with urllib.request.urlopen(request, timeout=10):
            pass
    except Exception as exc:  # noqa: BLE001 - die URL kann ein Geheimnis enthalten
        log(f'Alarm nicht zugestellt: {type(exc).__name__}', error=True)


def tick(provider, contact_fn, path: Path, apply: bool, grace_s: float, idle_s: float,
         now=None, sweeper=sweep, alerter=alert) -> int:
    now = time.time() if now is None else now
    try:
        live = owned(provider)
    except Exception as exc:  # noqa: BLE001
        log(f'Vast-Inventar nicht lesbar: {type(exc).__name__}', error=True)
        alerter('Vast-Inventar nicht lesbar, Kosten nicht prüfbar')
        return 3
    try:
        if not live:
            write_state(path, {})   # nächste Flotte beginnt mit voller Karenz
            log('0 Instanzen, nichts zu tun')
            return 0
        doomed, reason, state = decide(read_state(path), contact_fn(), now, grace_s, idle_s)
        write_state(path, state)
    except OSError as exc:  # ohne Zustand liefe die Karenz nie ab: laut scheitern
        log(f'Zustandsdatei nicht schreibbar: {type(exc).__name__}', error=True)
        alerter('Zustandsdatei nicht schreibbar, Notabschaltung wirkungslos')
        return 3
    if not doomed:
        log(f'{len(live)} Instanzen, {reason}')
        return 0
    if not apply:
        log(f'{len(live)} Instanzen, {reason} -> würde löschen (Trockenlauf, --apply fehlt)')
        return 0
    log(f'{len(live)} Instanzen, {reason} -> LÖSCHEN')
    left = sweeper(provider)
    if left == 0:
        write_state(path, {})
        log('0 Instanzen bestätigt')
        alerter(f'{len(live)} Instanzen gelöscht ({reason})')
        return 0
    log('Löschen NICHT bestätigt, nächster Lauf versucht es erneut', error=True)
    alerter(f'Löschen NICHT bestätigt ({reason}), bitte sofort in der Vast-Konsole prüfen')
    return 4


def minutes(name: str, default: float) -> float:
    value = float(os.environ.get(name, '').strip() or default)
    if not math.isfinite(value) or value <= 0:
        raise ValueError(name)
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--apply', action='store_true', help='wirklich löschen')
    args = parser.parse_args()
    url, token = os.environ.get('VAST_APP_URL', '').strip(), os.environ.get('DEADMAN_SCRAPE_TOKEN', '').strip()
    missing = [name for name, value in (('VAST_API_KEY', os.environ.get('VAST_API_KEY', '').strip()),
                                        ('VAST_APP_URL', url), ('DEADMAN_SCRAPE_TOKEN', token)) if not value]
    if missing:
        log('fehlt: ' + ', '.join(missing), error=True)
        return 2
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != 'https' or not parts.hostname:
        log('VAST_APP_URL muss eine https-Adresse sein', error=True)
        return 2
    try:
        grace, idle, floor = minutes('DEADMAN_GRACE_MINUTES', DEFAULT_GRACE_MIN), \
            minutes('DEADMAN_IDLE_MINUTES', DEFAULT_IDLE_MIN), min_grace_minutes()
    except (ValueError, KeyError, OSError) as exc:
        log(f'Zeitwerte ungültig: {exc}', error=True)
        return 2
    if grace < floor:
        log(f'DEADMAN_GRACE_MINUTES={grace:g} liegt unter der Kaltstartgrenze {floor:g}', error=True)
        return 2
    path = Path(os.environ.get('DEADMAN_STATE_FILE', '').strip() or '/var/lib/audiomonastry-deadman/state.json')
    return tick(load_provider(), lambda: probe_app(url, token, idle), path, args.apply, grace * 60, idle * 60)


if __name__ == '__main__':
    raise SystemExit(main())
