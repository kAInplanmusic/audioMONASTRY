#!/usr/bin/env python3
"""Eigener Vast-Lifecycle-Worker (TODO 3.1, Betreiber 2026-12-16).

Nur dieser Prozess hält den Vast-Schlüssel (Umgebung des Workers, nie auf dem
App-Server). Er fragt den Pod-Gesundheitsstatus der App (`/api/ai/fleet/status`,
`podHealth.roles.<rolle>`) ab und mietet eine ausgefallene, aus dem Router
genommene Rolle selbst neu (`gpu-pods.py up` mit `VAST_ONLY_ROLES=<rolle>`).

Schutz gegen Kostenlauf: ohne `--apply` nur Entscheidung (Trockenlauf), Abkühlzeit
je Rolle, höchstens N Mieten je Rolle/24 h, höchstens eine Miete gleichzeitig.
Zustand in `$VAST_STATE_DIR/lifecycle-worker.json` (0600).

  VAST_APP_URL (z. B. https://audiomonastry.de)  VAST_APP_TOKEN (x-studio-token)
"""
import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COOLDOWN_S = 600
MAX_RENTS_PER_ROLE_DAY = 3


def decide(roles: dict, state: dict, now: float, cooldown_s=COOLDOWN_S, max_day=MAX_RENTS_PER_ROLE_DAY) -> list:
    """Rollen, die jetzt neu gemietet werden sollen (Reihenfolge stabil)."""
    history = state.get('rents', {})
    out = []
    for role in sorted(roles):
        e = roles[role] or {}
        if e.get('inRotation', True) or not e.get('replacementRequestedAt'):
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


def tick(app_url, token, state_path: Path, apply: bool, now=None, fetch=fetch_status, renter=rent) -> list:
    now = time.time() if now is None else now
    state = read_state(state_path)
    todo = decide(fetch(app_url, token), state, now)[:1]  # höchstens eine Miete je Durchlauf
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
    ap.add_argument('--apply', action='store_true', help='wirklich mieten (kostet)')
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
            tick(url, token, sp, a.apply)
        except Exception as exc:  # App kurz weg: nie abbrechen, nicht mieten
            print(f'[worker] Status nicht lesbar: {exc}', file=sys.stderr, flush=True)
        if a.once:
            return 0
        time.sleep(a.interval)


if __name__ == '__main__':
    raise SystemExit(main())
