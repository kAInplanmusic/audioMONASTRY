"""Startknopf der KI-Karten auf edge-1: Miete, Fortschritt, Abbruch, Wiederanlauf."""
import contextlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('worker', ROOT / 'scripts/vast-lifecycle-worker.py')
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)
fp = w.fleet_power


class Child:
    pid = 2 ** 30  # gibt es nicht: killpg trifft nichts

    def __init__(self):
        self.code = None

    def poll(self):
        return self.code

    def wait(self):
        self.code = -9


class FleetPowerTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.dir = Path(folder.name)
        self.path = self.dir / 'lifecycle-worker.json'
        self.now, self.children, self.reports, self.downs, self.down_code, self.free, self.held = 1000.0, [], [], 0, 0, True, 0
        self.steps = []
        self.power = self.make()

    def make(self):
        def popen(*_a, **_k):
            self.children.append(Child())
            return self.children[-1]

        def down():
            self.downs += 1
            if self.down_code == 0:
                self.fleet(instances={}, promoted=False)
            return self.down_code

        @contextlib.contextmanager
        def lock():
            self.held += self.free
            yield self.free
            self.held -= self.free
        return fp.FleetPower(self.path, w.read_state, w.write_state, lock, self.reports.append, down,
                             popen=popen, clock=lambda: self.now, command=['x'],
                             hosts=lambda: self.steps.append('hosts'), share=lambda: self.steps.append('share'))

    def fleet(self, **values):
        w.write_state(self.dir / 'state.json', values)

    def wish(self, action, ident='a'):
        return {'phase': 'requested', 'id': ident, 'action': action}

    def promoted(self, **extra):
        self.fleet(instances={r: {'id': i, 'readyAt': 1} for i, r in enumerate(w.load_tiering())}, promoted=True, startedAt=self.now, **extra)

    def test_start_reports_progress_then_running_and_forgets_old_pauses(self):
        w.write_state(self.path, {'rents': {'voice': [900]}, 'idleStops': {'voice': 950}, 'pendingRents': {'ears': 1}})
        self.assertTrue(self.power.handle(self.wish('start'), True))
        self.assertEqual((self.reports[-1]['phase'], self.held, len(self.children)), ('starting', 1, 1))
        self.assertEqual(self.steps, ['hosts'])                          # gemiedene Rechner vor der ersten Miete laden
        self.fleet(instances={'voice': {}}, startedAt=1001, readyAtSeconds={'voice': 3}, allocationsEverCreated=1)
        self.power.poll({'phase': 'starting'}, 8.0)
        self.assertEqual(self.reports[-1], {'id': 'a', 'phase': 'starting', 'ready': 1, 'total': 8, 'message': 'Fertige Karten sind schon nutzbar.'})
        self.assertEqual(self.steps, ['hosts', 'share'])                 # Adresse der fertigen Karte geht sofort an die App
        self.promoted()
        self.children[0].code = 0
        self.power.poll({'phase': 'starting'}, 8.0)
        self.assertEqual((self.power.busy, self.held, self.downs), (False, 0, 0))
        self.assertEqual(self.steps[-1], 'hosts')
        self.assertEqual(self.reports[-1]['phase'], 'starting')          # erst die Adressen, dann „an“
        self.assertEqual(w.read_state(self.path), {'rents': {'voice': [900]}, 'timeoutDowns': {'voice': 900}})
        self.assertFalse(self.power.handle({'phase': 'starting', 'id': 'a'}, True))
        self.assertEqual((self.reports[-1]['phase'], self.reports[-1]['ready']), ('running', 8))
        count = len(self.reports)
        self.power.handle({**self.reports[-1]}, True)                    # unverändert: kein neuer Bericht
        self.assertEqual(len(self.reports), count)

    def test_host_list_survives_the_servers_and_app_outage_never_stops_a_start(self):
        row = {'machineId': 5, 'reason': 'langsam', 'at': 2000.0, 'role': 'music', 'ttl': 9e5}
        w.write_state(self.dir / 'bad-hosts.json', [{**row, 'machineId': 4}])
        sent = []

        def post(_u, _t, path, signed, body, _what, answer):
            sent.append((path, signed == 'host-memory|' + body['payload'], json.loads(body['payload'])))
            return {'rows': [row, {**row, 'machineId': 4, 'at': 1.0}]}
        self.assertTrue(w.sync_host_memory('u', 't', self.dir, post=post))
        self.assertEqual(sent, [('/api/ai/fleet/host-memory', True, [{**row, 'machineId': 4}])])
        self.assertEqual({(r['machineId'], r['at']) for r in w.read_state(self.dir / 'bad-hosts.json')}, {(4, 2000.0), (5, 2000.0)})
        self.assertFalse(w.sync_host_memory('u', 't', self.dir, post=lambda *_a, **_k: False))
        self.power.hosts = self.power.share = lambda: 1 / 0
        self.power.handle(self.wish('start'), True)
        self.assertEqual((self.reports[-1]['phase'], len(self.children)), ('starting', 1))

    def test_dry_run_locked_and_already_running_never_rent(self):
        self.power.handle(self.wish('start'), False)
        self.assertIn('Trockenlauf', self.reports[-1]['message'])
        self.free = False
        self.power.handle(self.wish('start'), True)
        self.assertEqual(self.reports[-1]['phase'], 'failed')
        self.free = True
        self.promoted()
        self.power.handle(self.wish('start'), True)
        self.assertEqual((self.reports[-1]['phase'], self.children, self.power.busy), ('running', [], False))

    def test_retries_only_while_nothing_was_rented_and_names_the_reason(self):
        self.power.handle(self.wish('start'), True)
        for attempt in range(fp.MAX_TRIES):
            (self.dir / 'fleet-start.log').write_text('RuntimeError: No complete eight-role offer assignment\n')
            self.children[-1].code = 4
            self.power.poll(None, 8.0)
            self.now += fp.RETRY_S
            if self.power.busy:
                self.power.poll(None, 8.0)
        self.assertEqual((len(self.children), self.downs), (fp.MAX_TRIES, 1))
        self.assertEqual(self.reports[-1]['message'], 'Gerade gibt es nicht genug passende Karten. Es laufen keine Karten.')

    def test_partial_failure_timeout_empty_credit_and_stop_delete_everything(self):
        def failed():
            self.fleet(instances={'voice': {}}, startedAt=self.now, allocationsEverCreated=1)
            self.children[-1].code = 4
            self.power.poll(None, 8.0)

        def late():
            self.now += fp.MAX_RENT_S + 1
            self.power.poll(None, 8.0)
        cases = [(failed, 'failed'), (late, 'failed'), (lambda: self.power.poll(None, 0.0), 'failed'),
                 (lambda: self.power.poll(self.wish('stop', 'b'), 8.0), 'off'), (self.power.abort, 'failed')]
        for number, (event, phase) in enumerate(cases, 1):
            self.power.handle(self.wish('start'), True)
            event()
            self.assertEqual((self.reports[-1]['phase'], self.downs, self.power.busy, self.held), (phase, number, False, 0))
            self.assertNotIn('powerRun', w.read_state(self.path))

    def test_unknown_credit_does_not_abort(self):
        self.power.handle(self.wish('start'), True)
        self.power.poll(None, None)
        self.assertTrue(self.power.busy)

    def test_restart_deletes_half_rental_but_keeps_finished_fleet(self):
        self.power.handle(self.wish('start'), True)
        self.fleet(instances={'voice': {}}, promoted=False)
        fresh = self.make()
        self.down_code = 4
        self.assertFalse(fresh.recover())
        self.down_code = 0
        self.assertTrue(fresh.recover())
        self.assertEqual(self.downs, 2)
        self.power.handle(self.wish('start'), True)
        self.promoted()
        self.assertTrue(self.make().recover())
        self.assertEqual(self.downs, 2)

    def test_unconfirmed_stop_is_repeated_even_for_a_finished_fleet(self):
        self.promoted()
        self.down_code = 4
        self.power.handle(self.wish('stop'), True)
        self.assertEqual(self.reports[-1]['phase'], 'stopping')
        self.down_code = 0
        self.assertTrue(self.power.recover())
        self.power.handle({'phase': 'stopping', 'id': 'a'}, True)
        self.assertEqual((self.reports[-1]['phase'], self.downs), ('off', 2))

    def test_loop_rests_while_renting_and_still_reports_credit(self):
        ticks, credits = [], []

        def once(power):
            w.run_once('u', 't', self.path, True, self.power, fetch=lambda *_: {'power': power}, credit_fn=lambda: 7.5,
                       credit_poster=lambda *a: credits.append(a[2]), reset=lambda *_: False, ticker=lambda: ticks.append(1))
        once(self.wish('start'))
        once({'phase': 'starting', 'id': 'a'})
        self.assertEqual((ticks, credits, self.power.busy), ([1], [7.5], True))

    def test_switched_off_fleet_is_no_outage(self):
        self.fleet(instances={}, promoted=False)
        down = {'podHealth': {'roles': {'brain': {'inRotation': False, 'replacementRequestedAt': 5}}}}
        rented = []
        self.assertEqual(w.tick('u', 't', self.path, True, 1000, lambda *_: down, rented.append), [])
        self.assertEqual(rented, [])


if __name__ == '__main__':
    unittest.main()
