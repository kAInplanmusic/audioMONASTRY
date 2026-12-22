#!/usr/bin/env python3
"""Eigener Vast-Lifecycle-Worker (TODO 3.1, Betreiber 2026-12-16).

Nur dieser Prozess hält den Vast-Schlüssel (Umgebung des Workers, nie auf dem
App-Server). Er fragt den Pod-Gesundheitsstatus der App (`/api/ai/fleet/status`,
`podHealth.roles.<rolle>`) ab und mietet eine ausgefallene, aus dem Router
genommene Rolle selbst neu (`gpu-pods.py up` mit `VAST_ONLY_ROLES=<rolle>`).

Schutz gegen Kostenlauf: ohne `--apply` nur Entscheidung (Trockenlauf), Abkühlzeit
je Rolle, höchstens N Mieten je Rolle/24 h, höchstens eine Miete gleichzeitig.
Zustand in `$VAST_STATE_DIR/lifecycle-worker.json` (0600).

Aufräumen (ebenfalls nur mit `--apply`, Reihenfolge je Durchlauf):
  * Guthaben 0 (Vast-Konto, gleiche Rechnung wie `vast-pods.py`) -> ganze Flotte
    `gpu-pods.py down --yes`, keine Neumiete.
  * Zeitüberschreitung: eine vom Worker gemietete Rolle meldet nach der harten
    Kaltstartgrenze (`coldStartTargetMinutes + coldStartGraceMinutes`,
    `deploy/gpu-provider.json`) kein `lastOkAt` -> `gpu-pods.py down --yes --role R`.
  * Rollen-Leerlauf WÄHREND der Nutzung (Betreiber 2026-12-16): nur bei App
    `active` (`/api/idle-signal`) und nur Rollen, die nach `pod-fleet.json` `tiering`
    effektiv `on-demand` sind (Bereitzeit <= ON_DEMAND_MAX_READY_SECONDS aus
    `fleetTiering.ts`). Rollensignal aus `/api/ai/fleet/status`:
    `podStartTriggers.pods[].lastActivityAt`, `podStartTriggers.autoStop.busy/idleMs`
    und `podQueues[]`. Untätig länger als `idleMs`, nicht busy, keine Warteschlange
    -> `gpu-pods.py stop --yes --role R` (gestoppt, nicht gelöscht). Bedarf
    (Auftrag läuft/wartet, Pod-Zustand `starting` oder App-Weckwunsch `wakeWanted`)
    -> `resume --yes --role R`. Die App ruft Vast nie selbst auf; ihr "AI on" prüft das
    Guthaben, das dieser Worker meldet (`POST /api/ai/fleet/worker-report`, Zeitstempel und
    HMAC-SHA256 mit eigenem Geheimnis `AI_FLEET_WORKER_SECRET`; das Geheimnis selbst wird nie gesendet).
    Unbekannte Aktivität = kein Stopp; always-on-Rollen bleiben provisioniert.
  * App-Leerlauf (`idle`/`unknown`): der Worker stoppt und startet nichts. Das
    Gesamt-Löschen auf 0 EUR macht allein `fleet-idle-teardown.py` (`down` der
    ganzen Flotte, einschließlich gestoppter Rollen) - eine Zuständigkeit.
  * Ersatzmiete nur bei App `active`: sonst sieht der Worker die vom Idle-Teardown
    gelöschten Pods als Ausfall und mietet die Flotte wieder an. Während der Miete hält er
    die Deploy-Sperre, die auch der Idle-Teardown prüft (wirkt nur auf demselben Rechner).
"""
import argparse
import contextlib
import hashlib
import hmac
import importlib.util
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COOLDOWN_S = 600
MAX_RENTS_PER_ROLE_DAY = 3


def _ts_const(path: str, name: str) -> float:
    """Konstante aus einer TS-Quelle lesen (eine Quelle, kein Nachbau)."""
    m = re.search(r'export const ' + name + r'\s*=\s*([0-9.]+)', (ROOT / path).read_text())
    if not m:
        raise RuntimeError(f'{name} nicht in {path}')
    return float(m.group(1))


ON_DEMAND_MAX_READY_SECONDS = _ts_const('src/core/ai/orchestrator/fleetTiering.ts', 'ON_DEMAND_MAX_READY_SECONDS')
IDLE_DEADLINE_S = _ts_const('server/idleSignal.ts', 'DEFAULT_IDLE_SHUTDOWN_MINUTES') * 60


def load_tiering(path: Path = ROOT / 'deploy/gpu/pod-fleet.json') -> dict:
    """Rolle -> tiering aus pods[] und visPod (fehlend = always-on)."""
    fleet = json.loads(path.read_text())
    pods = list(fleet.get('pods', [])) + ([fleet['visPod']] if fleet.get('visPod') else [])
    return {p['role']: p.get('tiering') or {'startMode': 'always-on', 'measuredReadySeconds': None} for p in pods}


def effective_start_mode(tiering: dict) -> str:
    """Wie `effectiveStartMode` in fleetTiering.ts: Abruf nur bei gemessener Bereitzeit <= 60 s."""
    if tiering.get('startMode') != 'on-demand':
        return 'always-on'
    ready = tiering.get('measuredReadySeconds')
    if not isinstance(ready, (int, float)) or isinstance(ready, bool) or ready != ready or ready < 0:
        return 'always-on'
    return 'on-demand' if ready <= ON_DEMAND_MAX_READY_SECONDS else 'always-on'


def hard_ready_timeout_s(policy_path: Path = ROOT / 'deploy/gpu-provider.json') -> float:
    sys.path.insert(0, str(ROOT / 'scripts'))
    import cold_start_report as csr
    return csr.limits_seconds(json.loads(policy_path.read_text()))[1]


def _sec(value):
    """podHealth-Zeitstempel (ms aus Date.now) oder Sekunden -> Sekunden; None bleibt None."""
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return None
    return value / 1000.0 if value > 1e11 else float(value)


def decide_balance(credit) -> bool:
    """True = Guthaben nicht sicher positiv -> fail closed and stop the GPU fleet."""
    if credit is None:
        return True
    return not (credit == credit and credit > 0)


def decide_timeouts(roles: dict, state: dict, now: float, timeout_s: float) -> list:
    """Rollen, deren letzte Worker-Miete nach `timeout_s` nie bereit wurde (je Miete höchstens einmal)."""
    done = state.get('timeoutDowns', {})
    out = []
    for role, times in sorted(state.get('rents', {}).items()):
        if not times:
            continue
        rented = max(times)
        if now - rented < timeout_s or done.get(role) == rented:
            continue
        ok = _sec((roles.get(role) or {}).get('lastOkAt'))
        if ok is not None and ok >= rented:
            continue
        out.append(role)
    return out


def role_activity(fleet: dict) -> dict:
    """Rolle -> {'lastActivityAt' (s|None), 'busy', 'demand'} aus `/api/ai/fleet/status`."""
    triggers = fleet.get('podStartTriggers') or {}
    busy = set((triggers.get('autoStop') or {}).get('busy') or [])
    queued = {q.get('pod') for q in fleet.get('podQueues') or [] if q.get('running') or q.get('waiting')}
    out = {}
    for pod in triggers.get('pods') or []:
        role = pod.get('pod')
        out[role] = {'lastActivityAt': _sec(pod.get('lastActivityAt')), 'busy': role in busy or role in queued,
                     # Weckwunsch der App (`wakeWanted`, Betreiber 2026-12-16): die App ruft Vast nie selbst auf
                     'demand': role in queued or pod.get('state') == 'starting' or pod.get('wakeWanted') is True}
    return out


def role_idle_s(fleet: dict):
    ms = ((fleet.get('podStartTriggers') or {}).get('autoStop') or {}).get('idleMs')
    return ms / 1000.0 if isinstance(ms, (int, float)) and ms > 0 else None


def decide_role_stops(tiering: dict, idle: dict, fleet: dict, now: float, stopped=()) -> list:
    """Während der Nutzung: on-demand-Rollen ohne Aktivität seit `idleMs` stoppen."""
    if not idle or idle.get('verdict') != 'active':
        return []  # App-Leerlauf/unklar: nicht zuständig (fleet-idle-teardown löscht alles)
    limit = role_idle_s(fleet)
    if limit is None:
        return []
    act = role_activity(fleet)
    out = []
    for role, t in sorted(tiering.items()):
        a = act.get(role)
        if role in stopped or effective_start_mode(t) != 'on-demand' or not a or a['busy']:
            continue
        if a['lastActivityAt'] is not None and now - a['lastActivityAt'] >= limit:
            out.append(role)
    return out


def decide_resume(state: dict, idle: dict, fleet: dict) -> list:
    """Gestoppte Rollen mit Bedarf (Auftrag läuft/wartet oder Wecken), nur bei App `active`."""
    if not idle or idle.get('verdict') != 'active':
        return []
    act = role_activity(fleet)
    return sorted(r for r in state.get('idleStops', {}) if (act.get(r) or {}).get('demand'))


def decide(roles: dict, state: dict, now: float, cooldown_s=COOLDOWN_S, max_day=MAX_RENTS_PER_ROLE_DAY) -> list:
    """Rollen, die jetzt neu gemietet werden sollen (Reihenfolge stabil)."""
    history = state.get('rents', {})
    out = []
    for role in sorted(roles):
        e = roles[role] or {}
        if e.get('inRotation', True) or not e.get('replacementRequestedAt'):
            continue
        if role in state.get('idleStops', {}):  # absichtlich gestoppt: Wiederaufnahme statt Neumiete
            continue
        times = [t for t in history.get(role, []) if now - t < 86400]
        if times and now - max(times) < cooldown_s:
            continue
        if len(times) >= max_day:
            continue
        out.append(role)
    return out


def fetch_status(app_url: str, token: str, timeout=15) -> dict:
    """Ganze Antwort von `/api/ai/fleet/status` (podHealth, podStartTriggers, podQueues)."""
    req = urllib.request.Request(app_url.rstrip('/') + '/api/ai/fleet/status',
                                 headers={'x-studio-token': token} if token else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def fetch_idle(app_url: str, token: str, timeout=15) -> dict:
    req = urllib.request.Request(app_url.rstrip('/') + f'/api/idle-signal?thresholdSec={int(IDLE_DEADLINE_S)}',
                                 headers={'x-studio-token': token} if token else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def fetch_credit():
    """Vast-Guthaben wie `vast-pods.py` (balance + credit); Fehler -> None (fail-safe: nichts löschen)."""
    try:
        spec = importlib.util.spec_from_file_location('vast_pods', ROOT / 'scripts/vast-pods.py')
        vp = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(vp)
        account = vp.api('GET', '/api/v0/users/current/')
        return float(account.get('balance') or 0) + float(account.get('credit') or 0)
    except Exception as exc:  # noqa: BLE001 - Antworttexte enthalten ggf. Geheimnisse
        print(f'[worker] Guthaben nicht lesbar: {type(exc).__name__}', file=sys.stderr, flush=True)
        return None


def post_credit(app_url: str, token: str, credit, timeout=15) -> None:
    """Guthaben an die App melden (`POST /api/ai/fleet/worker-report`). Die App hält keinen
    Vast-Schlüssel; "AI on" prüft nur diesen Bericht (fail-closed bei fehlendem/veraltetem)."""
    if credit is None:
        return
    secret = os.environ.get('AI_FLEET_WORKER_SECRET', '')
    if not secret:  # ohne eigenes Worker-Geheimnis lehnt die App ohnehin ab (fail-closed)
        print('[worker] AI_FLEET_WORKER_SECRET fehlt: Guthabenbericht nicht gesendet', file=sys.stderr, flush=True)
        return
    stamp, value = str(int(time.time() * 1000)), str(credit)
    signature = hmac.new(secret.encode(), f'{stamp}|{value}'.encode(), hashlib.sha256).hexdigest()
    headers = {'Content-Type': 'application/json', 'x-fleet-worker-timestamp': stamp,
               'x-fleet-worker-signature': signature,
               **({'x-studio-token': token} if token else {})}
    req = urllib.request.Request(app_url.rstrip('/') + '/api/ai/fleet/worker-report', method='POST',
                                 data=json.dumps({'creditUsd': value}).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout):
            pass
    except Exception as exc:  # noqa: BLE001 - Melden ist best effort, nie Abbruch
        print(f'[worker] Guthabenbericht an App fehlgeschlagen: {type(exc).__name__}', file=sys.stderr, flush=True)


def read_state(path: Path) -> dict:
    try:
        return json.loads(path.read_text())
    except (OSError, ValueError):
        return {'rents': {}}


def write_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_suffix('.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        json.dump(state, f)
    os.replace(tmp, path)


def _teardown_module():
    spec = importlib.util.spec_from_file_location('fleet_idle_teardown', ROOT / 'scripts/fleet-idle-teardown.py')
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@contextlib.contextmanager
def fleet_lock(module=None):
    """Gemeinsame Sperre mit Deploy und Idle-Teardown (eine Prüfung: `deploy_running`).
    Liefert False, wenn ein lebender Prozess sie hält - dann nicht mieten."""
    mod = module or _teardown_module()
    fd = None
    if not mod.deploy_running():
        with contextlib.suppress(FileExistsError):
            fd = os.open(mod.DEPLOY_LOCK, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    if fd is None:
        yield False
        return
    with os.fdopen(fd, 'w') as f:
        f.write(str(os.getpid()))
    try:
        yield True
    finally:
        mod.DEPLOY_LOCK.unlink(missing_ok=True)


def rent(role: str) -> int:
    env = {**os.environ, 'VAST_ONLY_ROLES': role}
    return subprocess.call([sys.executable, str(ROOT / 'scripts/gpu-pods.py'), 'up', '--yes'], env=env)


def gpu_pods(command: str, role=None) -> int:
    """`gpu-pods.py <down|stop|resume> --yes` (ganze Flotte) bzw. `--role R` (nur diese Rolle)."""
    cmd = [sys.executable, str(ROOT / 'scripts/gpu-pods.py'), command, '--yes']
    return subprocess.call(cmd + (['--role', role] if role else []))


def teardown(role=None) -> int:
    return gpu_pods('down', role)


def cleanup(app_url, token, state_path: Path, apply: bool, now: float, fleet: dict,
            credit_fn=fetch_credit, idle_fn=fetch_idle, tiering=None, timeout_s=None, downer=teardown,
            pods=gpu_pods, reporter=None) -> dict:
    """Guthaben 0 / Zeitüberschreitung: löschen; Rollen-Leerlauf bei laufender App: stoppen, bei Bedarf fortsetzen.
    Liefert {'all': bool, 'roles': [vom Mieten ausgenommen], 'appActive': bool (sonst keine Miete)}."""
    roles = (fleet.get('podHealth') or {}).get('roles') or {}
    state = read_state(state_path)
    note = '' if apply else ' (Trockenlauf, --apply fehlt)'
    credit = credit_fn()
    if reporter is not None:
        reporter(app_url, token, credit)
    if decide_balance(credit):
        reason = 'Guthaben nicht lesbar' if credit is None else 'Guthaben aufgebraucht'
        print(f'[worker] {reason} -> fail-closed: ganze Flotte löschen, Neumieten sperren' + note, flush=True)
        if apply:
            exit_code = downer(None)
            print(f'[worker] gpu-pods down -> Exit {exit_code}', flush=True)
            if exit_code != 0:
                print('[worker] WARNUNG: Flottenabbau nicht bestätigt; unabhängige Kostenkontrolle erforderlich', file=sys.stderr, flush=True)
        return {'all': True, 'roles': [], 'appActive': False}
    timeout_s = hard_ready_timeout_s() if timeout_s is None else timeout_s
    timed_out = decide_timeouts(roles, state, now, timeout_s)
    try:
        idle = idle_fn(app_url, token)
    except Exception as exc:  # App-Signal unlesbar: kein Leerlauf-Löschen
        print(f'[worker] Idle-Signal nicht lesbar: {exc}', file=sys.stderr, flush=True)
        idle = {}
    stops = state.get('idleStops', {})
    idle_roles = [r for r in decide_role_stops(load_tiering() if tiering is None else tiering, idle, fleet, now,
                                               stopped=stops) if r not in timed_out]
    for role in timed_out:
        print(f'[worker] {role}: löschen (nicht bereit nach Zeitgrenze){note}', flush=True)
        if not apply:
            continue
        state.setdefault('timeoutDowns', {})[role] = max(state['rents'][role])
        stops.pop(role, None)
        state['idleStops'] = stops
        write_state(state_path, state)
        print(f'[worker] {role}: gpu-pods down --role -> Exit {downer(role)}', flush=True)
    for role in idle_roles:
        print(f'[worker] {role}: stoppen (Rolle untätig bei laufender App){note}', flush=True)
        if not apply:
            continue
        code = pods('stop', role)
        print(f'[worker] {role}: gpu-pods stop --role -> Exit {code}', flush=True)
        if code == 0:  # nur bestätigt gestoppte Rollen gelten als gestoppt
            stops[role] = now
            state['idleStops'] = stops
            write_state(state_path, state)
    resumed = []
    for role in decide_resume(state, idle, fleet):
        print(f'[worker] {role}: fortsetzen (Bedarf){note}', flush=True)
        if not apply:
            continue
        # zählt wie eine Miete: Abkühlzeit gegen Doppelmiete, Tageslimit, Zeitgrenze bis bereit
        state.setdefault('rents', {}).setdefault(role, []).append(now)
        write_state(state_path, state)
        resumed.append(role)
        code = pods('resume', role)
        print(f'[worker] {role}: gpu-pods resume --role -> Exit {code}', flush=True)
        # Erfolg oder Fehlschlag: Rolle verlässt den Stopp-Zustand; bei Fehlschlag übernimmt die
        # normale Ersatzmiete (mit Abkühlzeit/Tageslimit), sobald die App sie als ausgefallen meldet.
        stops.pop(role, None)
        state['idleStops'] = stops
        write_state(state_path, state)
    targets = sorted(set(timed_out) | set(stops) | set(resumed))
    return {'all': False, 'roles': targets, 'appActive': bool(idle) and idle.get('verdict') == 'active'}


def tick(app_url, token, state_path: Path, apply: bool, now=None, fetch=fetch_status, renter=rent,
         cleaner=None, lock=fleet_lock) -> list:
    now = time.time() if now is None else now
    fleet = fetch(app_url, token)
    roles = (fleet.get('podHealth') or {}).get('roles') or {}
    if cleaner is not None:
        cleaned = cleaner(app_url, token, state_path, apply, now, fleet)
        if cleaned['all']:
            return []  # kein Guthaben: nie mieten
        if not cleaned['appActive']:
            return []  # App im Leerlauf/unklar: der Teardown löscht gerade oder gleich - nicht nachmieten
        roles = {r: e for r, e in roles.items() if r not in cleaned['roles']}
    state = read_state(state_path)
    todo = decide(roles, state, now)[:1]  # höchstens eine Miete je Durchlauf
    for role in todo:
        print(f'[worker] {role}: Ersatz nötig' + ('' if apply else ' (Trockenlauf, --apply fehlt)'), flush=True)
        if not apply:
            continue
        with lock() as free:
            if not free:
                print(f'[worker] {role}: Deploy/Abbau läuft (Sperre aktiv) - keine Miete', flush=True)
                return []
            state.setdefault('rents', {}).setdefault(role, []).append(now)  # vor der Miete: auch Fehlversuche zählen
            write_state(state_path, state)
            code = renter(role)
        print(f'[worker] {role}: gpu-pods up -> Exit {code}', flush=True)
    return todo


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--apply', action='store_true', help='wirklich mieten/löschen (kostet bzw. löscht)')
    ap.add_argument('--once', action='store_true')
    ap.add_argument('--interval', type=int, default=60)
    a = ap.parse_args()
    url = os.environ.get('VAST_APP_URL', '')
    if not url:
        print('VAST_APP_URL fehlt', file=sys.stderr)
        return 2
    token = os.environ.get('VAST_APP_TOKEN', '')
    sp = Path(os.environ.get('VAST_STATE_DIR', '/data/vast-fleet')) / 'lifecycle-worker.json'
    while True:
        try:
            tick(url, token, sp, a.apply, cleaner=lambda *args: cleanup(*args, reporter=post_credit))
        except Exception as exc:  # App kurz weg: nie abbrechen, nicht mieten
            print(f'[worker] Status nicht lesbar: {exc}', file=sys.stderr, flush=True)
        if a.once:
            return 0
        time.sleep(a.interval)


if __name__ == '__main__':
    raise SystemExit(main())
