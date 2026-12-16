"""Lifecycle-Worker: Entscheidung, Abkühlzeit, Tageslimit, Trockenlauf."""
import importlib.util
import json
import unittest.mock
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('worker', ROOT / 'scripts/vast-lifecycle-worker.py')
w = importlib.util.module_from_spec(spec)
spec.loader.exec_module(w)

DOWN = {'inRotation': False, 'replacementRequestedAt': 5}
UP = {'inRotation': True, 'replacementRequestedAt': None}


class WorkerTests(unittest.TestCase):
    def test_only_removed_and_requested_roles(self):
        roles = {'brain': DOWN, 'ears': UP, 'voice': {'inRotation': False, 'replacementRequestedAt': None}}
        self.assertEqual(w.decide(roles, {}, 1000), ['brain'])

    def test_cooldown_and_daily_limit(self):
        roles = {'brain': DOWN}
        self.assertEqual(w.decide(roles, {'rents': {'brain': [900]}}, 1000), [])
        self.assertEqual(w.decide(roles, {'rents': {'brain': [900]}}, 900 + w.COOLDOWN_S), ['brain'])
        self.assertEqual(w.decide(roles, {'rents': {'brain': [100, 200, 300]}}, 5000), [])
        self.assertEqual(w.decide(roles, {'rents': {'brain': [100, 200, 300]}}, 100 + 86400), ['brain'])

    def test_dry_run_never_rents_and_apply_rents_one(self):
        calls = []
        fetch = lambda *_: {'brain': DOWN, 'ears': DOWN}
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            self.assertEqual(w.tick('u', 't', sp, False, 1000, fetch, calls.append), ['brain'])
            self.assertEqual(calls, [])
            self.assertEqual(w.tick('u', 't', sp, True, 1000, fetch, lambda r: calls.append(r) or 0), ['brain'])
            self.assertEqual(calls, ['brain'])
            # sofort danach: brain in Abkühlzeit -> ears an der Reihe
            self.assertEqual(w.tick('u', 't', sp, True, 1001, fetch, lambda r: calls.append(r) or 0), ['ears'])


ON_DEMAND = {'startMode': 'on-demand', 'measuredReadySeconds': 40}
TIERING = {'brain': {'startMode': 'always-on', 'measuredReadySeconds': None}, 'voice': ON_DEMAND,
           'music': {'startMode': 'on-demand', 'measuredReadySeconds': 61},
           'ears': {'startMode': 'on-demand', 'measuredReadySeconds': None}}
IDLE = {'verdict': 'idle', 'idle': True, 'idleForSec': 1800}


class CleanupDecisionTests(unittest.TestCase):
    def test_constants_come_from_existing_sources(self):
        self.assertEqual(w.ON_DEMAND_MAX_READY_SECONDS, 60)
        self.assertEqual(w.IDLE_DEADLINE_S, 1800)
        self.assertEqual(w.hard_ready_timeout_s(), 1800)
        self.assertEqual(set(w.load_tiering()), {'brain', 'ears', 'voice', 'music', 'studio', 'audio-brain', 'song', 'vis'})

    def test_effective_mode_matches_fleet_tiering_rule(self):
        self.assertEqual(w.effective_start_mode(ON_DEMAND), 'on-demand')
        self.assertEqual(w.effective_start_mode({'startMode': 'on-demand', 'measuredReadySeconds': 60}), 'on-demand')
        for t in TIERING['music'], TIERING['ears'], TIERING['brain'], {'startMode': 'on-demand', 'measuredReadySeconds': -1}:
            self.assertEqual(w.effective_start_mode(t), 'always-on')

    def test_idle_only_on_demand_roles_after_deadline(self):
        self.assertEqual(w.decide_idle(TIERING, IDLE), ['voice'])
        self.assertEqual(w.decide_idle(TIERING, {**IDLE, 'idleForSec': 1799}), [])
        self.assertEqual(w.decide_idle(TIERING, {'verdict': 'unknown', 'idle': False, 'idleForSec': 9999}), [])
        self.assertEqual(w.decide_idle(TIERING, {}), [])
        # heutige Konfiguration: alle always-on -> nie Leerlauf-Löschung
        self.assertEqual(w.decide_idle(w.load_tiering(), IDLE), [])

    def test_timeout_only_unready_worker_rentals_once(self):
        st = {'rents': {'brain': [1000], 'ears': [1000]}}
        roles = {'brain': {'lastOkAt': None}, 'ears': {'lastOkAt': 1500 * 1000}}  # ms wie Date.now
        self.assertEqual(w.decide_timeouts(roles, st, 1000 + 1799, 1800), [])
        self.assertEqual(w.decide_timeouts(roles, st, 1000 + 1800, 1800), ['brain'])
        st['timeoutDowns'] = {'brain': 1000}
        self.assertEqual(w.decide_timeouts(roles, st, 5000, 1800), [])
        st['rents']['brain'].append(4000)  # neue Miete -> wieder prüfbar
        self.assertEqual(w.decide_timeouts(roles, st, 4000 + 1800, 1800), ['brain'])

    def test_balance(self):
        self.assertTrue(w.decide_balance(0))
        self.assertTrue(w.decide_balance(-1.5))
        self.assertTrue(w.decide_balance(float('nan')))
        self.assertFalse(w.decide_balance(0.01))
        self.assertFalse(w.decide_balance(None))


class CleanupExecutionTests(unittest.TestCase):
    def run_cleanup(self, sp, apply, credit=5.0, idle=IDLE, roles=None, now=10000):
        downs = []
        res = w.cleanup('u', 't', sp, apply, now, roles or {}, credit_fn=lambda: credit,
                        idle_fn=lambda *_: idle, tiering=TIERING, timeout_s=1800,
                        downer=lambda r: downs.append(r) or 0)
        return res, downs

    def test_dry_run_never_deletes(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            w.write_state(sp, {'rents': {'brain': [1000]}})
            self.assertEqual(self.run_cleanup(sp, False, credit=0), ({'all': True, 'roles': []}, []))
            self.assertEqual(self.run_cleanup(sp, False), ({'all': False, 'roles': ['brain', 'voice']}, []))
            self.assertNotIn('timeoutDowns', w.read_state(sp))

    def test_apply_zero_balance_deletes_all_and_blocks_rent(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            res, downs = self.run_cleanup(sp, True, credit=0)
            self.assertEqual(downs, [None])
            rents = []
            cleaner = lambda *a: w.cleanup(*a, credit_fn=lambda: 0, idle_fn=lambda *_: {}, tiering=TIERING,
                                            timeout_s=1800, downer=lambda r: 0)
            self.assertEqual(w.tick('u', 't', sp, True, 1000, lambda *_: {'brain': DOWN}, rents.append, cleaner), [])
            self.assertEqual(rents, [])

    def test_apply_role_downs_and_idle_role_not_rerented_until_active(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            w.write_state(sp, {'rents': {'brain': [1000]}})
            res, downs = self.run_cleanup(sp, True)
            self.assertEqual(downs, ['brain', 'voice'])
            st = w.read_state(sp)
            self.assertEqual(st['timeoutDowns'], {'brain': 1000})
            self.assertIn('voice', st['idleDowns'])
            self.assertEqual(w.decide({'voice': DOWN}, st, 99999), [])
            self.run_cleanup(sp, True, idle={'verdict': 'active', 'idle': False})
            self.assertEqual(w.decide({'voice': DOWN}, w.read_state(sp), 99999), ['voice'])

    def test_unreadable_balance_or_idle_is_fail_safe(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            def boom(*_):
                raise OSError('weg')
            downs = []
            res = w.cleanup('u', 't', sp, True, 10000, {}, credit_fn=lambda: None, idle_fn=boom,
                            tiering=TIERING, timeout_s=1800, downer=lambda r: downs.append(r) or 0)
            self.assertEqual((res, downs), ({'all': False, 'roles': []}, []))

    def test_teardown_command_uses_gpu_pods_role_down(self):
        with unittest.mock.patch.object(w.subprocess, 'call', return_value=0) as call:
            w.teardown('voice')
            w.teardown()
        self.assertEqual(call.call_args_list[0].args[0][1:], [str(ROOT / 'scripts/gpu-pods.py'), 'down', '--yes', '--role', 'voice'])
        self.assertEqual(call.call_args_list[1].args[0][1:], [str(ROOT / 'scripts/gpu-pods.py'), 'down', '--yes'])


class RoleDownTests(unittest.TestCase):
    def test_vast_pods_role_down_deletes_only_that_role(self):
        from types import SimpleNamespace
        spec2 = importlib.util.spec_from_file_location('vp', ROOT / 'scripts/vast-pods.py')
        vp = importlib.util.module_from_spec(spec2)
        spec2.loader.exec_module(vp)
        b = {'id': 1, 'label': 'audiomonastry-vast-brain-1'}
        v = {'id': 2, 'label': 'audiomonastry-vast-voice-2'}
        vh = {'id': 3, 'label': 'audiomonastry-vast-voice-3'}
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 'state.json'
            sp.write_text(json.dumps({'instances': {'brain': b, 'voice': v}, 'hedges': {'voice': vh}, 'promoted': True}))
            with unittest.mock.patch.object(vp, 'instances', side_effect=[[b, v, vh], [b]]), \
                    unittest.mock.patch.object(vp, 'destroy') as destroy:
                self.assertEqual(0, vp.run(SimpleNamespace(command='down', yes=True, state_dir=Path(d), role=['voice'])))
            self.assertEqual(sorted(c.args[0] for c in destroy.call_args_list), [2, 3])
            st = json.loads(sp.read_text())
            self.assertEqual((st['instances'], st['hedges'], st['promoted']), ({'brain': b}, {}, True))
            with unittest.mock.patch.object(vp, 'instances', side_effect=[[b], [b]]):
                with self.assertRaisesRegex(RuntimeError, 'ownership'):
                    sp.write_text(json.dumps({'instances': {'brain': {'id': 1, 'label': 'fremd'}}}))
                    vp.run(SimpleNamespace(command='down', yes=True, state_dir=Path(d), role=['brain']))


if __name__ == '__main__':
    unittest.main()
