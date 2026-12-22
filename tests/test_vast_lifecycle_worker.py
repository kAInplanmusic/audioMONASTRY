"""Lifecycle-Worker: Entscheidung, Abkühlzeit, Tageslimit, Trockenlauf."""
import contextlib
import hashlib
import hmac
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


@contextlib.contextmanager
def free_lock():
    yield True


w.tick.__defaults__ = (*w.tick.__defaults__[:-1], free_lock)  # Tests rühren die echte /tmp-Sperre nicht an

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
        fetch = lambda *_: {'podHealth': {'roles': {'brain': DOWN, 'ears': DOWN}}}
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
ACTIVE = {'verdict': 'active', 'idle': False}
APP_IDLE = {'verdict': 'idle', 'idle': True, 'idleForSec': 9999}


def fleet(last=None, busy=(), queued=(), starting=(), idle_ms=900000, health=None, wanted=()):
    last = last or {}
    return {'podHealth': {'roles': health or {}},
            'podStartTriggers': {'autoStop': {'idleMs': idle_ms, 'busy': list(busy)},
                                 'pods': [{'pod': r, 'state': 'starting' if r in starting else 'ready',
                                           'lastActivityAt': last.get(r), 'wakeWanted': r in wanted} for r in TIERING]},
            'podQueues': [{'pod': r, 'running': [{'cls': 'x'}] if r in queued else [], 'waiting': []} for r in TIERING]}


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

    def test_role_stop_only_while_app_active_on_demand_and_untouched(self):
        now = 1_800_000_000
        old = {r: (now - 900) * 1000 for r in TIERING}  # ms wie Date.now, genau idleMs untätig
        self.assertEqual(w.decide_role_stops(TIERING, ACTIVE, fleet(old), now), ['voice'])
        # App-Leerlauf/unklar: Worker nicht zuständig (fleet-idle-teardown löscht alles)
        self.assertEqual(w.decide_role_stops(TIERING, APP_IDLE, fleet(old), now), [])
        self.assertEqual(w.decide_role_stops(TIERING, {'verdict': 'unknown'}, fleet(old), now), [])
        self.assertEqual(w.decide_role_stops(TIERING, ACTIVE, fleet({**old, 'voice': (now - 899) * 1000}), now), [])
        self.assertEqual(w.decide_role_stops(TIERING, ACTIVE, fleet(old, busy=['voice']), now), [])
        self.assertEqual(w.decide_role_stops(TIERING, ACTIVE, fleet(old, queued=['voice']), now), [])
        self.assertEqual(w.decide_role_stops(TIERING, ACTIVE, fleet({}), now), [])  # Aktivität unbekannt
        self.assertEqual(w.decide_role_stops(TIERING, ACTIVE, {}, now), [])          # Signal fehlt
        self.assertEqual(w.decide_role_stops(TIERING, ACTIVE, fleet(old), now, stopped={'voice': 1}), [])
        # heutige Konfiguration: alle always-on -> nie Stopp
        self.assertEqual(w.decide_role_stops(w.load_tiering(), ACTIVE, fleet(old), now), [])

    def test_resume_only_on_role_demand_while_app_active(self):
        st = {'idleStops': {'voice': 1}}
        self.assertEqual(w.decide_resume(st, ACTIVE, fleet()), [])
        self.assertEqual(w.decide_resume(st, ACTIVE, fleet(queued=['voice'])), ['voice'])
        self.assertEqual(w.decide_resume(st, ACTIVE, fleet(starting=['voice'])), ['voice'])
        self.assertEqual(w.decide_resume(st, APP_IDLE, fleet(queued=['voice'])), [])
        # Weckwunsch der App (sie ruft Vast nie selbst auf) zählt als Bedarf
        self.assertEqual(w.decide_resume(st, ACTIVE, fleet(wanted=['voice'])), ['voice'])
        self.assertEqual(w.decide_resume(st, APP_IDLE, fleet(wanted=['voice'])), [])
        # ein Weckwunsch schützt auch vor dem Leerlauf-Stopp
        self.assertTrue(w.role_activity(fleet(wanted=['voice']))['voice']['demand'])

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
        self.assertTrue(w.decide_balance(None))


class CreditReportTests(unittest.TestCase):
    def test_cleanup_reports_credit_to_app_before_deciding(self):
        seen = []
        with tempfile.TemporaryDirectory() as d:
            res = w.cleanup('u', 't', Path(d) / 's.json', False, 10000, fleet({r: 0 for r in TIERING}),
                            credit_fn=lambda: 7.5, idle_fn=lambda *_: ACTIVE, tiering=TIERING, timeout_s=1800,
                            downer=lambda r: 0, pods=lambda c, r: 0,
                            reporter=lambda url, tok, credit: seen.append((url, tok, credit)))
        self.assertEqual(seen, [('u', 't', 7.5)])
        self.assertFalse(res['all'])

    def test_post_credit_sends_only_the_number_and_skips_unknown(self):
        sent = []

        class Resp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake_urlopen(req, timeout=15):
            sent.append((req.full_url, req.get_method(), json.loads(req.data), req.headers))
            return Resp()
        with unittest.mock.patch.object(w.urllib.request, 'urlopen', side_effect=fake_urlopen), \
                unittest.mock.patch.dict(w.os.environ, {'AI_FLEET_WORKER_SECRET': ''}):
            w.post_credit('https://app.example/', 'tok', 3.0)  # ohne Worker-Geheimnis: nichts senden
        self.assertEqual(sent, [])
        with unittest.mock.patch.object(w.urllib.request, 'urlopen', side_effect=fake_urlopen), \
                unittest.mock.patch.dict(w.os.environ, {'AI_FLEET_WORKER_SECRET': 's' * 40}):
            w.post_credit('https://app.example/', 'tok', None)
            w.post_credit('https://app.example/', 'tok', 12.0)
        self.assertEqual(len(sent), 1)
        url, method, body, headers = sent[0]
        self.assertEqual((url, method, body), ('https://app.example/api/ai/fleet/worker-report', 'POST', {'creditUsd': '12.0'}))
        self.assertEqual(headers.get('X-studio-token'), 'tok')
        self.assertNotIn('s' * 40, str(headers))  # das Geheimnis selbst geht nie über die Leitung
        stamp = headers.get('X-fleet-worker-timestamp')
        self.assertAlmostEqual(int(stamp) / 1000, w.time.time(), delta=5)
        expected = hmac.new(b's' * 40, f"{stamp}|{body['creditUsd']}".encode(), hashlib.sha256).hexdigest()
        self.assertEqual(headers.get('X-fleet-worker-signature'), expected)

    def test_post_credit_failure_never_raises(self):
        with unittest.mock.patch.object(w.urllib.request, 'urlopen', side_effect=OSError('down')), \
                unittest.mock.patch.dict(w.os.environ, {'AI_FLEET_WORKER_SECRET': 's' * 40}):
            w.post_credit('https://app.example', '', 1.0)


class TeardownRaceTests(unittest.TestCase):
    def rents_for(self, idle, lock=free_lock):
        rents = []
        def idle_fn(*_):
            if isinstance(idle, Exception):
                raise idle
            return idle
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            cleaner = lambda *a: w.cleanup(*a, credit_fn=lambda: 5.0, idle_fn=idle_fn, tiering=TIERING,
                                            timeout_s=1800, downer=lambda r: 0, pods=lambda c, r: 0)
            w.tick('u', 't', sp, True, 1000, lambda *_: fleet(health={'brain': DOWN}),
                   lambda r: rents.append(r) or 0, cleaner, lock)
            return rents, w.read_state(sp)

    def test_rents_only_while_app_is_active(self):
        self.assertEqual(self.rents_for(ACTIVE)[0], ['brain'])
        for idle in (APP_IDLE, {'verdict': 'unknown'}, {}, OSError('weg')):
            self.assertEqual(self.rents_for(idle), ([], {'rents': {}}))

    def test_held_lock_blocks_rent_without_counting_it(self):
        @contextlib.contextmanager
        def held():
            yield False
        self.assertEqual(self.rents_for(ACTIVE, held), ([], {'rents': {}}))

    def test_lock_is_shared_with_idle_teardown_and_released(self):
        mod = w._teardown_module()
        with tempfile.TemporaryDirectory() as d:
            mod.DEPLOY_LOCK = Path(d) / 'deploy.lock'
            with w.fleet_lock(mod) as free:
                self.assertTrue(free)
                self.assertTrue(mod.deploy_running())  # Teardown sieht die laufende Miete
                with w.fleet_lock(mod) as second:
                    self.assertFalse(second)
                self.assertTrue(mod.DEPLOY_LOCK.exists())
            self.assertFalse(mod.DEPLOY_LOCK.exists())
            mod.DEPLOY_LOCK.write_text('999999999')  # toter Prozess: Sperre wird übernommen
            with w.fleet_lock(mod) as free:
                self.assertTrue(free)


class CleanupExecutionTests(unittest.TestCase):
    def run_cleanup(self, sp, apply, credit=5.0, idle=ACTIVE, fl=None, now=10000, code=0):
        downs, calls = [], []
        fl = fl if fl is not None else fleet({r: 0 for r in TIERING})
        res = w.cleanup('u', 't', sp, apply, now, fl, credit_fn=lambda: credit,
                        idle_fn=lambda *_: idle, tiering=TIERING, timeout_s=1800,
                        downer=lambda r: downs.append(r) or 0, pods=lambda c, r: calls.append((c, r)) or code)
        self.calls = calls
        return res, downs

    def test_dry_run_never_deletes_stops_or_resumes(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            w.write_state(sp, {'rents': {'brain': [1000]}, 'idleStops': {'ears': 1}})
            self.assertEqual(self.run_cleanup(sp, False, credit=0), ({'all': True, 'roles': [], 'appActive': False}, []))
            self.assertEqual(self.run_cleanup(sp, False), ({'all': False, 'roles': ['brain', 'ears'], 'appActive': True}, []))
            self.assertEqual(self.calls, [])
            self.run_cleanup(sp, False, fl=fleet(queued=['ears']))
            self.assertEqual(self.calls, [])
            self.assertEqual(w.read_state(sp), {'rents': {'brain': [1000]}, 'idleStops': {'ears': 1}})

    def test_apply_zero_balance_deletes_all_and_blocks_rent(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            res, downs = self.run_cleanup(sp, True, credit=0)
            self.assertEqual(downs, [None])
            rents = []
            cleaner = lambda *a: w.cleanup(*a, credit_fn=lambda: 0, idle_fn=lambda *_: {}, tiering=TIERING,
                                            timeout_s=1800, downer=lambda r: 0)
            self.assertEqual(w.tick('u', 't', sp, True, 1000, lambda *_: {'podHealth': {'roles': {'brain': DOWN}}}, rents.append, cleaner), [])
            self.assertEqual(rents, [])

    def test_apply_timeout_deletes_role_idle_stops_then_resumes_on_demand(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            w.write_state(sp, {'rents': {'brain': [1000]}})
            res, downs = self.run_cleanup(sp, True)
            self.assertEqual(downs, ['brain'])               # Zeitüberschreitung: löschen
            self.assertEqual(self.calls, [('stop', 'voice')])  # Rollen-Leerlauf: nur stoppen
            st = w.read_state(sp)
            self.assertEqual(st['timeoutDowns'], {'brain': 1000})
            self.assertEqual(st['idleStops'], {'voice': 10000})
            self.assertEqual(w.decide({'voice': DOWN}, st, 99999), [])  # gestoppt: keine Neumiete
            self.run_cleanup(sp, True, now=10100)               # kein zweiter Stopp
            self.assertEqual(self.calls, [])
            self.run_cleanup(sp, True, idle=APP_IDLE, fl=fleet(queued=['voice']), now=15000)
            self.assertEqual(self.calls, [])                    # App-Leerlauf: Worker hält still
            res, _ = self.run_cleanup(sp, True, fl=fleet(queued=['voice']), now=20000)
            self.assertEqual(self.calls, [('resume', 'voice')])
            self.assertIn('voice', res['roles'])
            st = w.read_state(sp)
            self.assertEqual(st.get('idleStops'), {})
            self.assertEqual(st['rents']['voice'], [20000])
            self.assertEqual(w.decide({'voice': DOWN}, st, 20001), [])

    def test_failed_stop_is_not_recorded(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            self.run_cleanup(sp, True, code=4)
            self.assertEqual(self.calls, [('stop', 'voice')])
            self.assertNotIn('voice', w.read_state(sp).get('idleStops', {}))

    def test_unreadable_balance_fails_closed_and_tears_down_instead_of_renting(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            downs = []
            res = w.cleanup('u', 't', sp, True, 10000, fleet({r: 0 for r in TIERING}), credit_fn=lambda: None,
                            idle_fn=lambda *_: ACTIVE, tiering=TIERING, timeout_s=1800,
                            downer=lambda r: downs.append(r) or 0)
            self.assertEqual((res, downs), ({'all': True, 'roles': [], 'appActive': False}, [None]))

    def test_gpu_pods_commands_are_role_scoped(self):
        with unittest.mock.patch.object(w.subprocess, 'call', return_value=0) as call:
            w.teardown('voice')
            w.teardown()
            w.gpu_pods('stop', 'voice')
            w.gpu_pods('resume', 'voice')
        gp = str(ROOT / 'scripts/gpu-pods.py')
        self.assertEqual([c.args[0][1:] for c in call.call_args_list], [
            [gp, 'down', '--yes', '--role', 'voice'], [gp, 'down', '--yes'],
            [gp, 'stop', '--yes', '--role', 'voice'], [gp, 'resume', '--yes', '--role', 'voice']])

    def test_gpu_pods_forwards_role_without_plan_or_promotion(self):
        spec3 = importlib.util.spec_from_file_location('gp', ROOT / 'scripts/gpu-pods.py')
        gp = importlib.util.module_from_spec(spec3)
        spec3.loader.exec_module(gp)
        for cmd in ('stop', 'resume', 'down'):
            with unittest.mock.patch.object(gp.sys, 'argv', ['gpu-pods.py', cmd, '--yes', '--role', 'voice']), \
                    unittest.mock.patch.object(gp.subprocess, 'call', return_value=0) as call, \
                    unittest.mock.patch.object(gp, 'wire_app') as wire:
                self.assertEqual(gp.main(), 0)
            fwd = call.call_args_list[-1].args[0]
            self.assertEqual(fwd[2], cmd)
            self.assertEqual(fwd[-2:], ['--role', 'voice'])
            self.assertNotIn('--images', fwd)
            wire.assert_not_called()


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


class RoleStopResumeTests(unittest.TestCase):
    def setUp(self):
        spec4 = importlib.util.spec_from_file_location('vp2', ROOT / 'scripts/vast-pods.py')
        self.vp = importlib.util.module_from_spec(spec4)
        spec4.loader.exec_module(self.vp)
        self.b = {'id': 1, 'label': 'audiomonastry-vast-brain-1'}
        self.v = {'id': 2, 'label': 'audiomonastry-vast-voice-2'}

    def ns(self, cmd, d):
        from types import SimpleNamespace
        return SimpleNamespace(command=cmd, yes=True, state_dir=Path(d), role=['voice'])

    def test_stop_role_only_and_resume_role(self):
        vp, b, v = self.vp, self.b, self.v
        stopped = {**v, 'intended_status': 'stopped', 'actual_status': 'exited'}
        sha = vp.hashlib.sha256(vp.shared.MANIFEST_PATH.read_bytes()).hexdigest()
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 'state.json'
            (Path(d) / 'runtime.env').write_text('x')
            sp.write_text(json.dumps({'instances': {'brain': b, 'voice': v}, 'promoted': True, 'manifestSha256': sha}))
            with unittest.mock.patch.object(vp, 'instances', side_effect=[[b, v], [b, stopped]]), \
                    unittest.mock.patch.object(vp, 'set_instance_state') as st:
                self.assertEqual(0, vp.run(self.ns('stop', d)))
            st.assert_called_once_with(2, 'stopped')
            state = json.loads(sp.read_text())
            self.assertIn('voice', state['stoppedRoles'])
            self.assertEqual((state['instances'], state['promoted']), ({'brain': b, 'voice': v}, True))
            self.assertTrue((Path(d) / 'runtime.env').exists())
            running = {**v, 'actual_status': 'running'}
            with unittest.mock.patch.object(vp, 'instances', side_effect=[[b, stopped], [b, running]]), \
                    unittest.mock.patch.object(vp, 'api', return_value={'balance': 3}), \
                    unittest.mock.patch.object(vp, 'set_instance_state') as st:
                self.assertEqual(0, vp.run(self.ns('resume', d)))
            st.assert_called_once_with(2, 'running')
            self.assertEqual(json.loads(sp.read_text())['stoppedRoles'], {})

    def test_resume_blocked_without_credit_or_stop_record(self):
        vp, b, v = self.vp, self.b, self.v
        sha = vp.hashlib.sha256(vp.shared.MANIFEST_PATH.read_bytes()).hexdigest()
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 'state.json'
            sp.write_text(json.dumps({'instances': {'voice': v}, 'manifestSha256': sha}))
            with self.assertRaisesRegex(RuntimeError, 'not stopped'):
                vp.run(self.ns('resume', d))
            sp.write_text(json.dumps({'instances': {'voice': v}, 'manifestSha256': sha, 'stoppedRoles': {'voice': {}}}))
            with unittest.mock.patch.object(vp, 'api', return_value={'balance': 0, 'credit': 0}), \
                    unittest.mock.patch.object(vp, 'set_instance_state') as st:
                with self.assertRaisesRegex(RuntimeError, 'balance is zero'):
                    vp.run(self.ns('resume', d))
            st.assert_not_called()

    def test_stop_refuses_foreign_label(self):
        vp, v = self.vp, self.v
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / 'state.json').write_text(json.dumps({'instances': {'voice': v}}))
            with unittest.mock.patch.object(vp, 'instances', return_value=[{'id': 2, 'label': 'fremd'}]), \
                    unittest.mock.patch.object(vp, 'set_instance_state') as st:
                with self.assertRaisesRegex(RuntimeError, 'ownership'):
                    vp.run(self.ns('stop', d))
            st.assert_not_called()


if __name__ == '__main__':
    unittest.main()
