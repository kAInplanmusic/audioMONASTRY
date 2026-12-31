#!/usr/bin/env python3
"""Eigener Vast-Lifecycle-Worker (TODO 3.1, Betreiber 2026-12-16).

Nur dieser Prozess hält den Vast-Schlüssel (Umgebung des Workers, nie auf dem
App-Server). Er fragt den Pod-Gesundheitsstatus der App (`/api/ai/fleet/status`,
`podHealth.roles.<rolle>`) ab und mietet eine ausgefallene, aus dem Router
genommene Rolle selbst neu (`gpu-pods.py replace --role <rolle>`; die sieben anderen
Rollen laufen weiter). Die Miete wartet nicht auf den Kaltstart: jeder Durchlauf ruft für
noch nicht bereite Rollen `gpu-pods.py sync` auf und meldet der App danach Adresse und
Zertifikat der bereiten Rollen (`POST /api/ai/fleet/pod-endpoints`, HMAC wie unten). Nach
einem App-Neustart fehlen sie dort, der nächste Durchlauf meldet sie erneut.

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
  * Pausierte Karten beobachten (Betreiber 2026-12-30): eine Pause gibt die GPU beim Anbieter frei. Alle
    PAUSE_CHECK_S fragt der Worker nur lesend, ob sie noch zu haben ist (kein Wecken). Ist sie über LOST_CONFIRM_S
    durchgehend weg, die Instanz verschwunden oder das Wecken gescheitert (`lostPaused`), mietet er sofort Ersatz,
    nicht erst beim nächsten Auftrag. Tageslimit, eine Miete je Durchlauf und Preisgrenze gelten weiter.
  * App-Leerlauf (`idle`/`unknown`): der Worker stoppt und startet nichts. Das
    Gesamt-Löschen auf 0 EUR macht allein `fleet-idle-teardown.py` (`down` der
    ganzen Flotte, einschließlich gestoppter Rollen) - eine Zuständigkeit.
  * Ersatzmiete nur bei App `active`: sonst sieht der Worker die vom Idle-Teardown
    gelöschten Pods als Ausfall und mietet die Flotte wieder an. Während der Miete hält er
    die Deploy-Sperre, die auch der Idle-Teardown prüft (wirkt nur auf demselben Rechner).
    Auf edge-1 schützt die Nachprüfung: ist die App direkt nach der Miete
    nicht mehr `active`, löscht der Worker die eben gemietete Rolle wieder.
  * Flotte von außen gelöscht (GPU-Wächter im Portal, `services/portal-worker/src/gpuGuard.js`,
    oder edge-1 startet aus einem alten Snapshot): lebt keine einzige verbuchte Instanz mehr,
    setzt der Worker den Zustand zurück, statt alte Adressen zu melden und alles nachzumieten.

  * Startknopf der App (Betreiber 2026-12-31): erste Miete aller acht Rollen und Ausschalten auf Wunsch
    des Mixer-Halters (`scripts/fleet_power.py`). Solange die Miete läuft, ruht alles andere.

`--check` prüft nur die Einrichtung (Pflichtwerte, GHCR-Zugang, Guthaben, App) und mietet nichts.
"""
import argparse
import contextlib
import hashlib
import hmac
import importlib.util
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
import fleet_power  # noqa: E402
COOLDOWN_S = 600
MIN_OUTAGE_S = 120  # kurze Netzstörung: die App nimmt die Rolle selbst wieder auf, nicht löschen und neu mieten
MAX_RENTS_PER_ROLE_DAY = 3
WAKE_POLL_S = 10  # solange eine Abruf-Rolle gestoppt ist oder startet: der Weckwunsch wartet sonst bis zu zwei volle Takte
WAKE_WINDOW_S = 300
PAUSE_CHECK_S = 120  # Vast begrenzt Suchen je Tag; die Abfrage selbst kostet nichts
LOST_CONFIRM_S = 240  # eine einzelne leere Antwort des Marktplatzes ist noch kein Verlust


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
    """Wie `effectiveStartMode` in fleetTiering.ts: Abruf nur bei gemessener Bereitzeit bis zur Grenze der Rolle (Standard 60 s)."""
    if tiering.get('startMode') != 'on-demand':
        return 'always-on'
    ready = tiering.get('measuredReadySeconds')
    if not isinstance(ready, (int, float)) or isinstance(ready, bool) or ready != ready or ready < 0:
        return 'always-on'
    return 'on-demand' if ready <= tiering.get('maxReadySeconds', ON_DEMAND_MAX_READY_SECONDS) else 'always-on'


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


def watch_paused(state: dict, now: float, probe) -> list:
    """Pausierte Rollen nur lesend prüfen; liefert die endgültig verlorenen. `probe(role)`: 'free' | 'taken' | 'gone' | None.
    Unbekannt (None) ändert nichts: kein Ersatz auf Verdacht."""
    watch = {r: w for r, w in state.get('pauseWatch', {}).items() if r in state.get('idleStops', {})}
    lost = []
    for role in sorted(state.get('idleStops', {})):
        entry = watch.setdefault(role, {})
        if now - entry.get('checkedAt', 0) < PAUSE_CHECK_S:
            continue
        entry['checkedAt'] = now
        result = probe(role)
        if result == 'free':
            entry.pop('missingSince', None)
        elif result == 'gone':
            lost.append(role)
        elif result == 'taken' and now - entry.setdefault('missingSince', now) >= LOST_CONFIRM_S:
            lost.append(role)
    state['pauseWatch'] = watch
    return lost


def mark_lost(state: dict, role: str, now: float) -> None:
    state.get('idleStops', {}).pop(role, None)
    state.get('pauseWatch', {}).pop(role, None)
    state.setdefault('lostPaused', {})[role] = now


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
        if role in stopped or effective_start_mode(t) != 'on-demand' or not a or a['busy'] or a['demand']:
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
    lost = state.get('lostPaused', {})  # die App hält diese Rollen für „auf Abruf“ und meldet sie nicht als ausgefallen
    out = []
    for role in sorted(set(roles) | set(lost)):
        e = roles.get(role) or {}
        if role not in lost and (e.get('inRotation', True) or not e.get('replacementRequestedAt')):
            continue
        if role in state.get('idleStops', {}):  # absichtlich gestoppt: Wiederaufnahme statt Neumiete
            continue
        if role in state.get('pendingRents', {}):  # Ersatz lädt noch; ein Fehlschlag löscht ihn vorher
            continue
        if role not in lost and now - (_sec(e['replacementRequestedAt']) or 0) < MIN_OUTAGE_S:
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


def _vast_pods():
    spec = importlib.util.spec_from_file_location('vast_pods', ROOT / 'scripts/vast-pods.py')
    vp = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(vp)
    return vp


def fetch_credit():
    """Vast-Guthaben wie `vast-pods.py` (balance + credit); Fehler -> None (fail-safe: nichts löschen)."""
    try:
        return _vast_pods().account_credit()
    except Exception as exc:  # noqa: BLE001 - Antworttexte enthalten ggf. Geheimnisse
        print(f'[worker] Guthaben nicht lesbar: {type(exc).__name__}', file=sys.stderr, flush=True)
        return None


def probe_paused(state_dir: Path, provider=None):
    """Prüfer für `watch_paused`; Fehler -> None (unbekannt)."""
    def probe(role):
        try:
            vp = provider or _vast_pods()
            return vp.paused_gpu_state(read_state(state_dir / 'state.json')['instances'][role])
        except Exception as exc:  # noqa: BLE001 - Antworttexte enthalten ggf. Geheimnisse
            print(f'[worker] {role}: pausierte Karte nicht prüfbar: {type(exc).__name__}', file=sys.stderr, flush=True)
            return None
    return probe


def _post_signed(app_url: str, token: str, path: str, signed: str, body: dict, what: str, timeout=15, answer=False):
    """POST mit Zeitstempel und HMAC-SHA256(`<Zeitstempel>|<signed>`); das Geheimnis geht nie über die Leitung."""
    secret = os.environ.get('AI_FLEET_WORKER_SECRET', '')
    if not secret:  # ohne eigenes Worker-Geheimnis lehnt die App ohnehin ab (fail-closed)
        print(f'[worker] AI_FLEET_WORKER_SECRET fehlt: {what} nicht gesendet', file=sys.stderr, flush=True)
        return False
    stamp = str(int(time.time() * 1000))
    signature = hmac.new(secret.encode(), f'{stamp}|{signed}'.encode(), hashlib.sha256).hexdigest()
    headers = {'Content-Type': 'application/json', 'x-fleet-worker-timestamp': stamp,
               'x-fleet-worker-signature': signature,
               **({'x-studio-token': token} if token else {})}
    req = urllib.request.Request(app_url.rstrip('/') + path, method='POST',
                                 data=json.dumps(body).encode(), headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.load(resp) if answer else True
    except Exception as exc:  # noqa: BLE001 - Melden ist best effort, nie Abbruch
        print(f'[worker] {what} an App fehlgeschlagen: {type(exc).__name__}', file=sys.stderr, flush=True)
        return False


def post_credit(app_url: str, token: str, credit) -> None:
    """Guthaben an die App melden (`POST /api/ai/fleet/worker-report`). Die App hält keinen
    Vast-Schlüssel; "AI on" prüft nur diesen Bericht (fail-closed bei fehlendem/veraltetem)."""
    if credit is not None:
        _post_signed(app_url, token, '/api/ai/fleet/worker-report', str(credit), {'creditUsd': str(credit)}, 'Guthabenbericht')


def post_endpoints(app_url: str, token: str, endpoints: list) -> bool:
    """Adresse, Zertifikat und Preis bereiter Rollen an die App melden (`POST /api/ai/fleet/pod-endpoints`)."""
    payload = json.dumps(endpoints)
    return _post_signed(app_url, token, '/api/ai/fleet/pod-endpoints', 'pod-endpoints|' + payload,
                        {'payload': payload}, 'Pod-Adressen')


def post_power(app_url: str, token: str, report: dict) -> bool:
    """Stand des Startknopfs melden (`POST /api/ai/fleet/power-report`)."""
    payload = json.dumps(report)
    return _post_signed(app_url, token, '/api/ai/fleet/power-report', 'power-report|' + payload, {'payload': payload}, 'Stand der KI-Karten')


def sync_host_memory(app_url: str, token: str, state_dir: Path, post=_post_signed) -> bool:
    """Gemiedene Rechner mit der App tauschen (`POST /api/ai/fleet/host-memory`): `bad-hosts.json` ginge sonst mit edge-1 verloren."""
    path = state_dir / 'bad-hosts.json'

    def rows():
        try:
            return [r for r in json.loads(path.read_text()) if isinstance(r, dict) and 'machineId' in r]
        except (OSError, ValueError):
            return []
    payload = json.dumps([{'machineId': int(r['machineId']), 'reason': str(r.get('reason', ''))[:200], 'at': float(r.get('at', 0)),
                           'role': r.get('role', 'vis'), **({'ttl': r['ttl']} if r.get('ttl') else {})}
                          for r in sorted(rows(), key=lambda r: -float(r.get('at', 0)))[:300] if float(r.get('at', 0)) > 0])
    reply = post(app_url, token, '/api/ai/fleet/host-memory', 'host-memory|' + payload, {'payload': payload}, 'Rechnerliste', answer=True)
    if not isinstance(reply, dict) or not isinstance(reply.get('rows'), list):
        return False
    merged = {}
    for row in [*rows(), *reply['rows']]:
        if float(row.get('at', 0)) >= float(merged.get(row['machineId'], {}).get('at', 0)):
            merged[row['machineId']] = row
    write_state(path, list(merged.values()))
    return True


def endpoint_fingerprint(url: str, cert_pem: str) -> str:
    """Wie `endpointFingerprint` in server/podEndpoints.ts."""
    return hashlib.sha256(f'{url}|{cert_pem}'.encode()).hexdigest()[:16]


def sync_endpoints(app_url, token, state_dir: Path, fleet: dict, apply: bool, pods=None, poster=post_endpoints, starting=False) -> list:
    """Noch nicht bereite Rollen prüfen und der App jede Adresse melden, die sie noch nicht kennt.
    Liefert die Rollen, deren Pod endgültig fehlgeschlagen ist."""
    path = state_dir / 'state.json'
    recorded = read_state(path)
    if not recorded.get('promoted') and not starting:
        return []
    stopped = recorded.get('stoppedRoles', {})
    if apply and not starting and any(not item.get('readyAt') and role not in stopped for role, item in recorded['instances'].items()):
        (pods or gpu_pods)('sync')
        recorded = read_state(path)
    known = fleet.get('podEndpoints') or {}
    news = []
    for role, item in sorted(recorded.get('instances', {}).items()):
        if role in stopped or not item.get('readyAt') or not item.get('url'):
            continue
        cert = Path(item['cert']).read_text()
        if known.get(role) != endpoint_fingerprint(item['url'], cert):
            news.append({'role': role, 'url': item['url'], 'certPem': cert, 'podId': str(item['id']),
                         'eurPerHour': float(item['eurPerHour']),
                         # Zugang der App zu den Pods: nur signiert über TLS, auf app-1 liegt er in keiner Datei
                         **({'podToken': os.environ['AI_POD_TOKEN']} if os.environ.get('AI_POD_TOKEN') else {})})
    if news:
        roles = ', '.join(e['role'] for e in news)
        if not apply:
            print(f'[worker] neue Pod-Adresse für {roles} (Trockenlauf, --apply fehlt)', flush=True)
        elif poster(app_url, token, news):
            print(f'[worker] Pod-Adresse an App gemeldet: {roles}', flush=True)
    return sorted(recorded.get('roleFailures') or {})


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
    return gpu_pods('replace', role)


def gpu_pods(command: str, role=None) -> int:
    """`gpu-pods.py <down|stop|resume|sync> --yes` (ganze Flotte) bzw. `--role R` (nur diese Rolle; `replace` immer so)."""
    cmd = [sys.executable, str(ROOT / 'scripts/gpu-pods.py'), command, '--yes']
    return subprocess.call(cmd + (['--role', role] if role else []))


def teardown(role=None) -> int:
    return gpu_pods('down', role)


def cleanup(app_url, token, state_path: Path, apply: bool, now: float, fleet: dict,
            credit_fn=fetch_credit, idle_fn=fetch_idle, tiering=None, timeout_s=None, downer=teardown,
            pods=gpu_pods, reporter=None, prober=None) -> dict:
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
    pending = state.get('pendingRents', {})
    done = [r for r, at in pending.items() if r in timed_out or (_sec((roles.get(r) or {}).get('lastOkAt')) or 0) >= at]
    if apply and done:
        for role in done:
            pending.pop(role)
        write_state(state_path, state)
    try:
        idle = idle_fn(app_url, token)
    except Exception as exc:  # App-Signal unlesbar: kein Leerlauf-Löschen
        print(f'[worker] Idle-Signal nicht lesbar: {exc}', file=sys.stderr, flush=True)
        idle = {}
    stops = state.get('idleStops', {})
    idle_roles = [r for r in decide_role_stops(load_tiering() if tiering is None else tiering, idle, fleet, now,
                                               stopped=stops) if r not in timed_out and r not in pending]  # Ersatz lädt noch: nicht mittendrin stoppen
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
        # zählt bei Erfolg wie eine Miete: Abkühlzeit gegen Doppelmiete, Tageslimit, Zeitgrenze bis bereit
        state.setdefault('rents', {}).setdefault(role, []).append(now)
        write_state(state_path, state)
        resumed.append(role)
        code = pods('resume', role)
        if code == 0:  # `sync` meldet die neue Adresse in einem der nächsten Durchläufe
            state.setdefault('resumed', {})[role] = now
        print(f'[worker] {role}: gpu-pods resume --role -> Exit {code}', flush=True)
        # Erfolg oder Fehlschlag: Rolle verlässt den Stopp-Zustand; nach einem Fehlschlag wird sofort Ersatz gemietet.
        stops.pop(role, None)
        state['idleStops'] = stops
        if code != 0:
            state['rents'][role].remove(now)  # nichts gemietet: die Abkühlzeit darf den Ersatz nicht aufhalten
            mark_lost(state, role, now)
            resumed.remove(role)
        write_state(state_path, state)
    if apply and stops and bool(idle) and idle.get('verdict') == 'active':
        for role in watch_paused(state, now, prober or probe_paused(state_path.parent)):
            print(f'[worker] {role}: pausierte Karte ist beim Anbieter vergeben -> Ersatz', flush=True)
            mark_lost(state, role, now)
        write_state(state_path, state)
        stops = state['idleStops']
    targets = sorted(set(timed_out) | set(stops) | set(resumed))
    return {'all': False, 'roles': targets, 'appActive': bool(idle) and idle.get('verdict') == 'active'}


def poll_interval(state: dict, now: float, normal: float) -> float:
    """Kürzerer Takt nur, solange eine Rolle im Leerlauf gestoppt ist oder gerade fortgesetzt wurde."""
    waking = any(now - at < WAKE_WINDOW_S for at in state.get('resumed', {}).values())
    return min(normal, WAKE_POLL_S) if state.get('idleStops') or waking else normal


def tick(app_url, token, state_path: Path, apply: bool, now=None, fetch=fetch_status, renter=rent,
         cleaner=None, lock=fleet_lock, *, syncer=None, still_active=None, downer=teardown) -> list:
    now = time.time() if now is None else now
    fleet = fetch(app_url, token)
    roles = dict((fleet.get('podHealth') or {}).get('roles') or {})
    # Beim Start gescheiterte Rollen (Betriebs-Gate) haben keine Adresse, die App kann ihren Ausfall also nicht melden.
    recorded = read_state(state_path.parent / 'state.json')
    if recorded.get('promoted'):
        for role, row in (recorded.get('failedRoles') or {}).items():
            if role not in recorded['instances']:      # auch wenn der erste Ersatz wieder scheitert
                roles[role] = {'inRotation': False, 'replacementRequestedAt': row.get('at')}
    if cleaner is not None:
        cleaned = cleaner(app_url, token, state_path, apply, now, fleet)
        if cleaned['all']:
            return []  # kein Guthaben: nie mieten
        if not cleaned['appActive']:
            return []  # App im Leerlauf/unklar: der Teardown löscht gerade oder gleich - nicht nachmieten
        roles = {r: e for r, e in roles.items() if r not in cleaned['roles']}
    if recorded and 'instances' in recorded and not recorded.get('promoted'):
        return []  # ausgeschaltet oder nie fertig gemietet: gelöschte Karten sind kein Ausfall
    state = read_state(state_path)
    for role in (syncer(app_url, token, state_path.parent, fleet, apply) if syncer else []):
        if role not in state.get('pendingRents', {}):
            continue  # nur eigene Ersatzmieten; alles andere entscheidet der Gesundheitsstatus der App
        print(f'[worker] {role}: Ersatz endgültig fehlgeschlagen, löschen' + ('' if apply else ' (Trockenlauf, --apply fehlt)'), flush=True)
        if apply:
            state['pendingRents'].pop(role)
            state.setdefault('timeoutDowns', {})[role] = max(state['rents'][role])
            write_state(state_path, state)
            print(f'[worker] {role}: gpu-pods down --role -> Exit {downer(role)}', flush=True)
    for role in list(state.get('lostPaused', {})):
        if role in recorded.get('instances', {}) and role not in recorded.get('stoppedRoles', {}):
            state['lostPaused'].pop(role)  # inzwischen läuft eine andere Karte (z. B. neue Flotte): nichts zu ersetzen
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
            print(f'[worker] {role}: gpu-pods replace -> Exit {code}', flush=True)
            if code != 0:
                continue
            if still_active is not None and not still_active(app_url, token):
                # App fiel während der Miete in den Leerlauf: der Teardown hat den Pod womöglich nicht mehr gesehen
                print(f'[worker] {role}: App nicht mehr aktiv, eben gemietete Rolle löschen -> Exit {downer(role)}', flush=True)
                continue
            state.setdefault('pendingRents', {})[role] = now
            state.get('lostPaused', {}).pop(role, None)
            write_state(state_path, state)
    return todo


def fleet_gone(state_dir: Path, instances=None) -> bool:
    """True, wenn eine fertige Flotte verbucht ist, aber keine Instanz davon bei Vast noch existiert."""
    recorded = read_state(state_dir / 'state.json')
    if not recorded.get('promoted'):  # `up` läuft gerade oder es gibt keine Flotte
        return False
    ids = {str(item['id']) for kind in ('instances', 'hedges') for item in (recorded.get(kind) or {}).values()}
    if not ids:
        return False
    return not ids & {str(x['id']) for x in (instances or _vast_pods().instances)()}


def reset_gone_fleet(state_path: Path, apply: bool, instances=None, downer=teardown) -> bool:
    """Verbuchten Zustand einer gelöschten Flotte leeren. `down` löscht nur verbuchte IDs, hier also nichts."""
    if not fleet_gone(state_path.parent, instances):
        return False
    print('[worker] verbuchte Flotte existiert nicht mehr -> Zustand zurücksetzen, keine Neumiete'
          + ('' if apply else ' (Trockenlauf, --apply fehlt)'), flush=True)
    if apply and downer(None) == 0:
        state = read_state(state_path)
        write_state(state_path, {'rents': state.get('rents', {})})  # Tageslimit der Mieten bleibt
    return True


def run_once(url, token, state_path: Path, apply: bool, power, *, fetch=fetch_status, credit_fn=fetch_credit,
             credit_poster=post_credit, reset=reset_gone_fleet, ticker=None) -> None:
    """Ein Durchlauf: laufenden Start beobachten, sonst Wunsch der App ausführen, sonst der normale Betrieb."""
    if power.busy:
        try:
            wish = fetch(url, token).get('power')
        except Exception as exc:  # App kurz weg: der Start läuft weiter, die Grenzen gelten trotzdem
            print(f'[worker] Status nicht lesbar: {type(exc).__name__}', file=sys.stderr, flush=True)
            wish = None
        credit = credit_fn()
        credit_poster(url, token, credit)
        power.poll(wish, credit)
        return
    if apply and not power.recover():
        return
    if not reset(state_path, apply):
        (ticker or (lambda: tick(url, token, state_path, apply, cleaner=lambda *args: cleanup(*args, reporter=post_credit),
                                 syncer=sync_endpoints, still_active=app_is_active)))()
    power.handle(fetch(url, token).get('power'), apply)


def app_is_active(app_url: str, token: str) -> bool:
    try:
        return fetch_idle(app_url, token).get('verdict') == 'active'
    except Exception:  # noqa: BLE001 - nicht erreichbar = wahrscheinlich schon abgebaut
        return False


REQUIRED_ENV = {'VAST_API_KEY': 1, 'VAST_APP_URL': 1, 'AI_FLEET_WORKER_SECRET': 32, 'AI_POD_TOKEN': 32,
                'GHCR_USERNAME': 1, 'GHCR_PASSWORD': 1, 'HF_TOKEN': 1}


def check_setup(fetch=fetch_status, credit_fn=fetch_credit, provider=None) -> list:
    """Einrichtung prüfen, ohne zu mieten. Liefert die Fehler im Klartext, nie Werte von Schlüsseln."""
    problems = [f'{key} fehlt oder ist zu kurz' for key, length in REQUIRED_ENV.items()
                if len(os.environ.get(key, '').strip()) < length]
    if not os.environ.get('VAST_APP_URL', '').startswith('https://'):
        problems.append('VAST_APP_URL muss mit https:// beginnen')
    if problems:
        return problems
    vp = provider or _vast_pods()
    try:
        vp.shared.s3lite.S3Target.from_r2_env()
    except SystemExit as exc:
        problems.append(str(exc))
    try:
        vp.attested_images(argparse.Namespace(images=ROOT / 'deploy/vast/images.json'))
    except Exception as exc:  # noqa: BLE001 - ohne gültigen Nachweis scheitert jede Miete erst im Ernstfall
        problems.append(f'Image-Nachweis nicht prüfbar: {type(exc).__name__}')
    try:
        with fleet_lock():
            pass
    except OSError as exc:
        problems.append(f'Deploy-Sperre nicht schreibbar: {type(exc).__name__}')
    try:
        vp.verify_registry_access(json.loads((ROOT / 'deploy/vast/images.json').read_text()))
    except Exception as exc:  # noqa: BLE001
        problems.append(f'GHCR: {exc}' if isinstance(exc, RuntimeError) else f'GHCR nicht erreichbar: {type(exc).__name__}')
    if credit_fn() is None:
        problems.append('Vast-Guthaben nicht lesbar (VAST_API_KEY prüfen)')
    try:
        fetch(os.environ['VAST_APP_URL'], os.environ.get('VAST_APP_TOKEN', ''))
    except urllib.error.HTTPError as exc:
        problems.append(f'App lehnt den Status-Abruf ab (VAST_APP_TOKEN prüfen): HTTP {exc.code}')
    except Exception as exc:  # noqa: BLE001 - edge-1 kann vor app-1 fertig sein; der Dienst fragt jede Minute erneut
        print(f'[worker] Hinweis: App noch nicht erreichbar ({type(exc).__name__})', file=sys.stderr, flush=True)
    return problems


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--apply', action='store_true', help='wirklich mieten/löschen (kostet bzw. löscht)')
    ap.add_argument('--once', action='store_true')
    ap.add_argument('--interval', type=int, default=60)
    ap.add_argument('--check', action='store_true', help='nur Einrichtung prüfen (Exit 2 bei Fehlern)')
    a = ap.parse_args()
    if a.check:
        problems = check_setup()
        for problem in problems:
            print(f'[worker] FEHLER: {problem}', file=sys.stderr)
        print('[worker] Einrichtung unvollständig' if problems else '[worker] Einrichtung vollständig')
        return 2 if problems else 0
    url = os.environ.get('VAST_APP_URL', '')
    if not url:
        print('VAST_APP_URL fehlt', file=sys.stderr)
        return 2
    token = os.environ.get('VAST_APP_TOKEN', '')
    sp = Path(os.environ.get('VAST_STATE_DIR', '/data/vast-fleet')) / 'lifecycle-worker.json'
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())  # laufende Miete zu Ende verbuchen, dann beenden
    power = fleet_power.FleetPower(sp, read_state, write_state, fleet_lock, lambda report: post_power(url, token, report),
                                   teardown, command=fleet_power.up_command(ROOT),
                                   hosts=lambda: sync_host_memory(url, token, sp.parent),
                                   share=lambda: sync_endpoints(url, token, sp.parent, fetch_status(url, token), True, starting=True))
    while not stop.is_set():
        try:
            run_once(url, token, sp, a.apply, power)
        except Exception as exc:  # App kurz weg: nie abbrechen, nicht mieten
            print(f'[worker] Status nicht lesbar: {exc}', file=sys.stderr, flush=True)
        if a.once:
            return 0
        stop.wait(poll_interval(read_state(sp), time.time(), a.interval))
    power.abort()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
