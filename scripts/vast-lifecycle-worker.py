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
  * Leerlauf je Rolle: nur Rollen, die nach `pod-fleet.json` `tiering` effektiv
    `on-demand` sind (gemessene Bereitzeit <= ON_DEMAND_MAX_READY_SECONDS aus
    `fleetTiering.ts`), werden gelöscht, wenn `/api/idle-signal` `idle` meldet und
    `idleForSec` die Frist (DEFAULT_IDLE_SHUTDOWN_MINUTES aus `server/idleSignal.ts`)
    erreicht. always-on-Rollen fasst der Worker nie an (Gesamt-Teardown bleibt
    `fleet-idle-teardown.py`).

  VAST_APP_URL (z. B. https://audiomonastry.de)  VAST_APP_TOKEN (x-studio-token)
"""
import argparse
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
    """True = Guthaben aufgebraucht -> alles löschen. Unbekannt (None) -> nichts tun."""
    if credit is None:
        return False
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


def decide_idle(tiering: dict, idle: dict, deadline_s: float = IDLE_DEADLINE_S) -> list:
    """On-demand-Rollen, deren Leerlauffrist laut `/api/idle-signal` abgelaufen ist."""
    if not idle or idle.get('verdict') != 'idle' or idle.get('idle') is not True:
        return []
    idle_for = idle.get('idleForSec')
    if not isinstance(idle_for, (int, float)) or idle_for < deadline_s:
        return []
    return sorted(r for r, t in tiering.items() if effective_start_mode(t) == 'on-demand')


def decide(roles: dict, state: dict, now: float, cooldown_s=COOLDOWN_S, max_day=MAX_RENTS_PER_ROLE_DAY) -> list:
    """Rollen, die jetzt neu gemietet werden sollen (Reihenfolge stabil)."""
    history = state.get('rents', {})
    out = []
    for role in sorted(roles):
        e = roles[role] or {}
        if e.get('inRotation', True) or not e.get('replacementRequestedAt'):
            continue
        if role in state.get('idleDowns', {}):  # absichtlich im Leerlauf gelöscht: nicht neu mieten
            continue
        times = [t for t in history.get(role, []) if now - t < 86400]
        if times and now - max(times) < cooldown_s:
            continue
        if len(times) >= max_day:
            continue
        out.append(role)
    return out


def fetch_status(app_url: str, token: str, timeout=15) -> dict:
    req = urllib.request.Request(app_url.rstrip('/') + '/api/ai/fleet/status',
                                 headers={'x-studio-token': token} if token else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r).get('podHealth', {}).get('roles', {})


def fetch_idle(app_url: str, token: str, timeout=15) -> dict:
    req = urllib.request.Request(app_url.rstrip('/') + f'/api/idle-signal?thresholdSec={int(IDLE_DEADLINE_S)}',
                                 headers={'x-studio-token': token} if token else {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def fetch_credit():
    """Vast-Guthaben wie `vast-pods.py` (balance + credit); Fehler -> None (fail-safe: nichts löschen)."""
    try:
        import importlib.util
        spec = importlib.util.spec_from_file_location('vast_pods', ROOT / 'scripts/vast-pods.py')
        vp = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(vp)
        account = vp.api('GET', '/api/v0/users/current/')
        return float(account.get('balance') or 0) + float(account.get('credit') or 0)
    except Exception as exc:  # noqa: BLE001 - Antworttexte enthalten ggf. Geheimnisse
        print(f'[worker] Guthaben nicht lesbar: {type(exc).__name__}', file=sys.stderr, flush=True)
        return None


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


def rent(role: str) -> int:
    env = {**os.environ, 'VAST_ONLY_ROLES': role}
    return subprocess.call([sys.executable, str(ROOT / 'scripts/gpu-pods.py'), 'up', '--yes'], env=env)


def teardown(role=None) -> int:
    """`gpu-pods.py down --yes` (ganze Flotte) bzw. `--role R` (nur diese Rolle)."""
    cmd = [sys.executable, str(ROOT / 'scripts/gpu-pods.py'), 'down', '--yes']
    return subprocess.call(cmd + (['--role', role] if role else []))


def cleanup(app_url, token, state_path: Path, apply: bool, now: float, roles: dict,
            credit_fn=fetch_credit, idle_fn=fetch_idle, tiering=None, timeout_s=None, downer=teardown) -> dict:
    """Guthaben-, Zeitüberschreitungs- und Leerlauf-Aufräumen. Liefert {'all': bool, 'roles': [...]}."""
    state = read_state(state_path)
    note = '' if apply else ' (Trockenlauf, --apply fehlt)'
    if decide_balance(credit_fn()):
        print('[worker] Guthaben 0 -> ganze Flotte löschen' + note, flush=True)
        if apply:
            print(f'[worker] gpu-pods down -> Exit {downer(None)}', flush=True)
        return {'all': True, 'roles': []}
    timeout_s = hard_ready_timeout_s() if timeout_s is None else timeout_s
    timed_out = decide_timeouts(roles, state, now, timeout_s)
    try:
        idle = idle_fn(app_url, token)
    except Exception as exc:  # App-Signal unlesbar: kein Leerlauf-Löschen
        print(f'[worker] Idle-Signal nicht lesbar: {exc}', file=sys.stderr, flush=True)
        idle = {}
    idle_roles = decide_idle(load_tiering() if tiering is None else tiering, idle)
    if apply and idle.get('verdict') == 'active' and state.get('idleDowns'):
        state['idleDowns'] = {}  # Nutzung zurück: Ersatzmiete wieder erlaubt
        write_state(state_path, state)
    targets = sorted(set(timed_out) | set(idle_roles))
    for role in targets:
        why = 'nicht bereit nach Zeitgrenze' if role in timed_out else 'Leerlauffrist abgelaufen'
        print(f'[worker] {role}: löschen ({why}){note}', flush=True)
        if not apply:
            continue
        if role in timed_out:
            state.setdefault('timeoutDowns', {})[role] = max(state['rents'][role])
        else:
            state.setdefault('idleDowns', {})[role] = now
        write_state(state_path, state)
        print(f'[worker] {role}: gpu-pods down --role -> Exit {downer(role)}', flush=True)
    return {'all': False, 'roles': targets}


def tick(app_url, token, state_path: Path, apply: bool, now=None, fetch=fetch_status, renter=rent,
         cleaner=None) -> list:
    now = time.time() if now is None else now
    roles = fetch(app_url, token)
    if cleaner is not None:
        cleaned = cleaner(app_url, token, state_path, apply, now, roles)
        if cleaned['all']:
            return []  # kein Guthaben: nie mieten
        roles = {r: e for r, e in roles.items() if r not in cleaned['roles']}
    state = read_state(state_path)
    todo = decide(roles, state, now)[:1]  # höchstens eine Miete je Durchlauf
    for role in todo:
        print(f'[worker] {role}: Ersatz nötig' + ('' if apply else ' (Trockenlauf, --apply fehlt)'), flush=True)
        if not apply:
            continue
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
            tick(url, token, sp, a.apply, cleaner=cleanup)
        except Exception as exc:  # App kurz weg: nie abbrechen, nicht mieten
            print(f'[worker] Status nicht lesbar: {exc}', file=sys.stderr, flush=True)
        if a.once:
            return 0
        time.sleep(a.interval)


if __name__ == '__main__':
    raise SystemExit(main())
