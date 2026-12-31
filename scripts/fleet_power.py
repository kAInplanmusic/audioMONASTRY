"""Startknopf der App ausführen (Betreiber 2026-12-31): ganze Flotte mieten oder löschen.

Nur der Lifecycle-Worker auf edge-1 nutzt das. Die App nennt in `/api/ai/fleet/status` unter `power` einen
Wunsch mit eigener Kennung; jeder Wunsch wird höchstens einmal ausgeführt. `gpu-pods.py up` dauert rund
15 Minuten und läuft deshalb nebenher, der Worker meldet währenddessen Guthaben und Fortschritt.
Der Vermerk `powerRun` in `lifecycle-worker.json` macht eine unterbrochene Miete nach einem Neustart
auffindbar: sie wird gelöscht, nie weitergeführt.
"""
import json
import os
import signal
import subprocess
import sys
import time

MAX_RENT_S = 45 * 60      # danach löschen, egal wie weit der Start ist
RETRY_S = 90              # neuer Versuch, solange noch nichts gemietet wurde (kein passendes Angebot)
MAX_TRIES = 4
ROLES = 8
REASONS = (  # Text aus der Ausgabe von `up` -> Klartext für die App; alles andere steht nur im Protokoll auf edge-1
    ('balance is zero', 'Das Vast-Guthaben ist aufgebraucht.'),
    ('already has instances', 'Im Vast-Konto laufen schon andere Karten.'),
    ('eight-role offer', 'Gerade gibt es nicht genug passende Karten.'),
    ('authorized limit', 'Die Karten wären gerade teurer als erlaubt.'),
    ('SearchQuotaBlocked', 'Vast bremst gerade die Suche.'),
)


def recorded_fleet(state_dir) -> dict:
    try:
        return json.loads((state_dir / 'state.json').read_text())
    except (OSError, ValueError):
        return {}


def steady(state_dir) -> dict:
    """Stand ohne laufenden Wunsch, allein aus dem verbuchten Zustand."""
    fleet = recorded_fleet(state_dir)
    items = fleet.get('instances') or {}
    if not fleet.get('promoted') or not items:
        return {'phase': 'off', 'ready': 0, 'total': 0, 'message': ''}
    paused = fleet.get('stoppedRoles') or {}
    missing = ROLES - len(items)
    note = '; '.join(filter(None, [f'{len(paused)} in Pause' if paused else '', f'{missing} werden ersetzt' if missing else '']))
    return {'phase': 'running', 'ready': sum(1 for role, item in items.items() if item.get('readyAt') or role in paused), 'total': len(items), 'message': note}


class FleetPower:
    def __init__(self, state_path, read_state, write_state, lock, report, down, *, popen=subprocess.Popen, clock=time.time, command=None,
                 hosts=lambda: None, share=lambda: None):
        self.path, self.read, self.write, self.lock = state_path, read_state, write_state, lock
        self.report_to_app, self.down, self.popen, self.clock = report, down, popen, clock
        self.command = command
        self.hosts, self.share = hosts, share      # Rechnerliste mit der App tauschen; Adressen fertiger Karten melden
        self.child = self.held = None
        self.ident, self.begun, self.tries, self.retry_at = None, 0.0, 0, None

    @property
    def busy(self) -> bool:
        return self.ident is not None

    def report(self, phase, ready=0, total=0, message='', ident=None):
        self.report_to_app({'id': ident or self.ident, 'phase': phase, 'ready': ready, 'total': total, 'message': message})

    def _mark(self, value):
        state = self.read(self.path)
        if value is None:
            # Neue oder keine Flotte: Pausen, laufende Ersatzmieten und Zeitgrenzen der alten gelten nicht mehr, das Tageslimit schon.
            rents = {role: times for role, times in state.get('rents', {}).items() if times}
            state = {'rents': rents, 'timeoutDowns': {role: max(times) for role, times in rents.items()}}
        else:
            state['powerRun'] = value
        self.write(self.path, state)

    def recover(self):
        """Nach einem Neustart: eine unterbrochene eigene Miete löschen."""
        run = self.read(self.path).get('powerRun')
        if not run:
            return True
        print('[worker] KI-Karten: unterbrochener Start -> löschen', flush=True)
        if (run.get('stop') or not recorded_fleet(self.path.parent).get('promoted')) and self.down() != 0:
            return False  # Vermerk bleibt, nächster Durchlauf versucht es erneut
        self._mark(None)
        return True

    def handle(self, power, apply):
        """Neuen Wunsch der App annehmen oder den tatsächlichen Stand melden. True = der Durchlauf ist damit erledigt."""
        power = power or {}
        if power.get('phase') == 'requested' and power.get('id'):
            ident, action = power['id'], power.get('action')
            print(f'[worker] KI-Karten: {action} angefordert' + ('' if apply else ' (Trockenlauf, --apply fehlt)'), flush=True)
            if not apply:
                self.report('failed', message='Der Wächter läuft nur im Trockenlauf und mietet nichts.', ident=ident)
            elif action == 'stop':
                self.stop(ident)
            elif action == 'start':
                self.start(ident)
            return True
        now = steady(self.path.parent)
        shown = 'off' if power.get('phase') == 'failed' else power.get('phase')
        if power and (shown != now['phase'] or now['phase'] == 'running' and any(power.get(k) != now[k] for k in ('ready', 'total', 'message'))):
            self.report(**now, ident=power.get('id'))
        return False

    def start(self, ident):
        current = steady(self.path.parent)
        if current['phase'] == 'running':
            self.report(**current, ident=ident)
            return
        held = self.lock()
        if not held.__enter__():
            held.__exit__(None, None, None)
            self.report('failed', message='Gerade läuft ein Aufbau oder Abbau. Bitte später erneut versuchen.', ident=ident)
            return
        self.held, self.ident, self.begun, self.tries, self.retry_at = held, ident, self.clock(), 0, None
        self._mark({'id': ident, 'at': self.begun})
        self._quietly(self.hosts)
        self._spawn()
        self.report('starting', total=ROLES)

    def _spawn(self):
        self.tries += 1
        self.retry_at = None
        log = os.open(self.path.parent / 'fleet-start.log', os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            self.child = self.popen(self.command, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        finally:
            os.close(log)

    @staticmethod
    def _quietly(step):
        try:
            step()
        except Exception as exc:  # noqa: BLE001 - App kurz weg: der Start selbst läuft weiter
            print(f'[worker] KI-Karten: Abgleich mit der App fehlgeschlagen: {type(exc).__name__}', file=sys.stderr, flush=True)

    def _progress(self):
        fleet = recorded_fleet(self.path.parent)
        if fleet.get('startedAt', 0) < self.begun:  # noch der Zustand einer früheren Flotte
            return {}, 0
        return fleet, len(fleet.get('readyAtSeconds') or {})

    def poll(self, power, credit):
        """Laufenden Start beobachten; ein neuer Aus-Wunsch, leeres Guthaben oder Zeitablauf bricht ihn ab."""
        power = power or {}
        if power.get('phase') == 'requested' and power.get('action') == 'stop':
            self.stop(power['id'])
            return
        if power.get('phase') == 'requested' and power.get('id'):
            self.ident = power['id']
        if credit is not None and not credit > 0:
            self._fail('Das Vast-Guthaben ist aufgebraucht.')
            return
        if self.clock() - self.begun > MAX_RENT_S:
            self._fail('Der Start hat zu lange gedauert.')
            return
        fleet, ready = self._progress()
        if self.retry_at is not None:
            if self.clock() >= self.retry_at:
                self._spawn()
        else:
            code = self.child.poll()
            if code is not None:
                self._finished(code, fleet, ready)
                return
        if ready:  # erst die Adressen, dann die Zahl: die App schaltet damit fertige Karten frei
            self._quietly(self.share)
        self.report('starting', ready, ROLES, 'Suche passende Karten …' if not fleet.get('instances') else 'Fertige Karten sind schon nutzbar.' if ready else '')

    def _finished(self, code, fleet, ready):
        log = (self.path.parent / 'fleet-start.log').read_text(errors='replace')
        print(f'[worker] KI-Karten: gpu-pods up -> Exit {code}\n' + '\n'.join(log.splitlines()[-15:]), flush=True)
        if code == 0 and fleet.get('promoted'):
            # „an“ meldet erst der nächste Durchlauf, nachdem die App alle Adressen hat.
            self.report('starting', ready, ROLES, 'Verbinde mit der App …')
            self._release()
            return
        if not fleet.get('allocationsEverCreated') and self.tries < MAX_TRIES and not any(k in log for k in ('balance is zero', 'already has instances')):
            self.child, self.retry_at = None, self.clock() + RETRY_S
            self.report('starting', 0, ROLES, 'Suche passende Karten …')
            return
        self._fail(next((text for key, text in REASONS if key in log), 'Die Karten konnten nicht gestartet werden.'))

    def _kill(self):
        if self.child is not None and self.child.poll() is None:
            try:
                os.killpg(self.child.pid, signal.SIGKILL)  # samt Unterprozess; aufgeräumt wird danach über den verbuchten Zustand
            except ProcessLookupError:
                pass
            self.child.wait()

    def _release(self, clean=True):
        if clean:
            self._mark(None)
        self._quietly(self.hosts)  # was dieser Lauf über langsame Rechner gelernt hat
        if self.held is not None:
            self.held.__exit__(None, None, None)
        self.child = self.held = self.ident = self.retry_at = None

    def _fail(self, message):
        ident = self.ident
        self._kill()
        code = self.down()
        print(f'[worker] KI-Karten: Start abgebrochen ({message}) -> gpu-pods down Exit {code}', flush=True)
        self._release(clean=code == 0)
        self.report('failed', message=message + (' Es laufen keine Karten.' if code == 0 else ' Das Löschen ist noch nicht bestätigt, der Wächter versucht es weiter.'), ident=ident)

    def stop(self, ident):
        self.report('stopping', ident=ident)
        self._kill()
        code = self.down()
        print(f'[worker] KI-Karten: ausschalten -> gpu-pods down Exit {code}', flush=True)
        if code != 0:
            self._mark({'id': ident, 'at': self.clock(), 'stop': True})
        self._release(clean=code == 0)
        if code == 0:
            self.report('off', ident=ident)
        else:
            self.report('stopping', message='Das Löschen ist noch nicht bestätigt, der Wächter versucht es weiter.', ident=ident)

    def abort(self):
        """Der Dienst wird beendet: keine halbe Miete zurücklassen."""
        if self.busy:
            self._fail('Der Wächter wurde beendet.')


def up_command(root):
    return [sys.executable, str(root / 'scripts/gpu-pods.py'), 'up', '--yes']
