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
        self.assertEqual(w.effective_start_mode({'startMode': 'on-demand', 'measuredReadySeconds': 116, 'maxReadySeconds': 120}), 'on-demand')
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
        # heutige Konfiguration (Betreiber 2026-12-30): nur freigegebene Rollen mit Messwert
        real = w.load_tiering()
        every = fleet(old)
        every['podStartTriggers']['pods'] = [{'pod': r, 'state': 'ready', 'lastActivityAt': (now - 900) * 1000} for r in real]
        self.assertEqual(w.decide_role_stops(real, ACTIVE, every, now), ['music', 'song', 'studio', 'voice'])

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

    def test_faster_poll_only_while_a_role_sleeps_or_wakes(self):
        self.assertEqual(w.poll_interval({'rents': {'brain': [1]}}, 1000, 60), 60)  # heutiger Stand
        self.assertEqual(w.poll_interval({'idleStops': {'voice': 1}}, 1000, 60), w.WAKE_POLL_S)
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            w.write_state(sp, {'rents': {}, 'idleStops': {'voice': 1}})
            self.run_cleanup(sp, True, fl=fleet(queued=['voice']), now=20000)
            st = w.read_state(sp)
            self.assertEqual(w.poll_interval(st, 20010, 60), w.WAKE_POLL_S)
            self.assertEqual(w.poll_interval(st, 20000 + w.WAKE_WINDOW_S, 60), 60)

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


class PausedCardTests(unittest.TestCase):
    """Betreiber 2026-12-30: pausierte Karten beobachten, Verlust sofort ersetzen."""
    def cleanup(self, sp, now, answer='free', fl=None, idle=ACTIVE, apply=True, code=0):
        asked, calls = [], []
        res = w.cleanup('u', 't', sp, apply, now, fl or fleet(), credit_fn=lambda: 5.0, idle_fn=lambda *_: idle,
                        tiering=TIERING, timeout_s=1800, downer=lambda r: 0,
                        pods=lambda c, r: calls.append((c, r)) or code, prober=lambda r: asked.append(r) or answer)
        return res, asked, calls

    def stopped(self, d):
        sp = Path(d) / 's.json'
        w.write_state(sp, {'rents': {}, 'idleStops': {'voice': 1}})
        return sp

    def test_free_card_stays_paused_and_is_asked_only_every_two_minutes(self):
        with tempfile.TemporaryDirectory() as d:
            sp = self.stopped(d)
            asked = [self.cleanup(sp, now)[1] for now in (10000, 10010, 10000 + w.PAUSE_CHECK_S)]
            self.assertEqual([['voice'], [], ['voice']], asked)
            self.assertEqual({'voice': 1}, w.read_state(sp)['idleStops'])
            self.assertEqual([], w.decide({'voice': DOWN}, w.read_state(sp), 99999))

    def test_one_empty_answer_or_unknown_is_no_loss(self):
        with tempfile.TemporaryDirectory() as d:
            sp = self.stopped(d)
            for step, answer in enumerate(('taken', 'free', 'taken', None, None)):
                self.cleanup(sp, 10000 + step * w.PAUSE_CHECK_S, answer)
            self.assertIn('voice', w.read_state(sp)['idleStops'])
            self.assertNotIn('voice', w.read_state(sp).get('lostPaused', {}))

    def test_confirmed_loss_rents_a_substitute_without_any_request(self):
        with tempfile.TemporaryDirectory() as d:
            sp = self.stopped(d)
            for step in range(3):
                res, _, _ = self.cleanup(sp, 10000 + step * w.PAUSE_CHECK_S, 'taken')
            self.assertNotIn('voice', res['roles'])
            rents = []
            cleaner = lambda *a: {'all': False, 'roles': [], 'appActive': True}
            now = 10000 + 3 * w.PAUSE_CHECK_S
            self.assertEqual(['voice'], w.tick('u', 't', sp, True, now, lambda *_: fleet(), lambda r: rents.append(r) or 0, cleaner))
            st = w.read_state(sp)
            self.assertEqual((rents, st['lostPaused'], st['pendingRents']), (['voice'], {}, {'voice': now}))
            _, _, calls = self.cleanup(sp, now + 10, fl=fleet({'voice': 1}))
            self.assertEqual([], calls)                      # Ersatz lädt: nicht gleich wieder pausieren

    def test_vanished_instance_is_lost_at_once(self):
        with tempfile.TemporaryDirectory() as d:
            sp = self.stopped(d)
            self.cleanup(sp, 10000, 'gone')
            self.assertEqual(['voice'], w.decide({}, w.read_state(sp), 10001))

    def test_failed_wake_up_rents_immediately_and_keeps_cooldown_and_daily_limit(self):
        with tempfile.TemporaryDirectory() as d:
            sp = self.stopped(d)
            _, asked, calls = self.cleanup(sp, 20000, fl=fleet(queued=['voice']), code=4)
            self.assertEqual(([('resume', 'voice')], []), (calls, asked))
            st = w.read_state(sp)
            self.assertEqual(['voice'], w.decide({}, st, 20000))
            st['rents']['voice'] = [20000]
            self.assertEqual([], w.decide({}, st, 20001))
            st['rents']['voice'] = [1, 2, 3]
            self.assertEqual([], w.decide({}, st, 20000))

    def test_no_question_in_dry_run_or_app_idle(self):
        with tempfile.TemporaryDirectory() as d:
            sp = self.stopped(d)
            self.assertEqual([], self.cleanup(sp, 10000, 'gone', apply=False)[1])
            self.assertEqual([], self.cleanup(sp, 10000, 'gone', idle=APP_IDLE)[1])

    def test_stale_loss_never_replaces_a_running_card(self):
        with tempfile.TemporaryDirectory() as d:
            sp = Path(d) / 's.json'
            w.write_state(sp, {'rents': {}, 'lostPaused': {'voice': 1}})
            w.write_state(Path(d) / 'state.json', {'promoted': True, 'instances': {'voice': {'id': 9}}})
            self.assertEqual([], w.tick('u', 't', sp, True, 5000, lambda *_: fleet(), lambda r: 0))

    def test_state_question_is_read_only_and_only_occupied_means_taken(self):
        vp = w._vast_pods()
        item = {'id': 7, 'machineId': 11, 'label': 'x'}
        offer = lambda n, rentable, rented: {'num_gpus': n, 'rentable': rentable, 'rented': rented}
        cases = [([offer(1, True, True)], 'free'), ([offer(1, False, False), offer(4, False, True)], 'free'),
                 ([offer(1, False, True)], 'taken'), ([], None), ([offer(2, False, True)], None)]
        with unittest.mock.patch.object(vp, 'instances', return_value=[{'id': 7, 'label': 'x'}]), \
                unittest.mock.patch.object(vp, 'api', side_effect=AssertionError('kein Schreibzugriff')):
            for offers, expected in cases:
                with unittest.mock.patch.object(vp.planner, 'search', return_value=offers) as search:
                    self.assertEqual(expected, vp.paused_gpu_state(item))
                    self.assertEqual({'eq': 11}, search.call_args[0][0]['machine_id'])
            self.assertEqual('gone', vp.paused_gpu_state({**item, 'id': 8}))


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


class EndpointSyncTests(unittest.TestCase):
    CERT = '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n'

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.cert = self.dir / 'c.crt'
        self.cert.write_text(self.CERT)

    def write(self, promoted=True, stopped=(), **roles):
        items = {r: {'id': 7, 'cert': str(self.cert), 'eurPerHour': 0.4, **extra} for r, extra in roles.items()}
        (self.dir / 'state.json').write_text(json.dumps(
            {'promoted': promoted, 'instances': items, 'stoppedRoles': {r: {} for r in stopped}}))

    def sync(self, fl=None, apply=True, on_sync=lambda: None):
        calls, posts = [], []
        failed = w.sync_endpoints('u', 't', self.dir, fl or {}, apply, pods=lambda c, r=None: calls.append(c) or on_sync(),
                                  poster=lambda u, t, e: posts.append(e) or True)
        return failed, calls, posts

    def test_reports_only_ready_endpoints_the_app_does_not_know(self):
        url = 'https://203.0.113.5:1234'
        self.write(brain={'readyAt': 1, 'url': url}, voice={'readyAt': 1, 'url': url}, stopped=('voice',))
        failed, calls, posts = self.sync()
        self.assertEqual((failed, calls), ([], []))
        self.assertEqual(posts, [[{'role': 'brain', 'url': url, 'certPem': self.CERT, 'podId': '7', 'eurPerHour': 0.4}]])
        known = {'podEndpoints': {'brain': w.endpoint_fingerprint(url, self.CERT)}}
        self.assertEqual(self.sync(known)[2], [])           # bekannt: nichts senden
        self.assertEqual(len(self.sync({'podEndpoints': {}})[2]), 1)  # App neu gestartet: erneut senden
        self.assertEqual(self.sync(apply=False)[2], [])

    def test_ready_roles_are_reported_while_the_fleet_is_still_starting(self):
        url, posts = 'https://203.0.113.5:1234', []
        self.write(promoted=False, brain={'readyAt': 1, 'url': url}, voice={'url': url})
        w.sync_endpoints('u', 't', self.dir, {}, True, pods=lambda *_: self.fail('kein sync neben dem laufenden Start'),
                         poster=lambda _u, _t, e: posts.append([x['role'] for x in e]) or True, starting=True)
        self.assertEqual(posts, [['brain']])

    def test_unready_role_is_checked_then_reported(self):
        url = 'https://203.0.113.5:1234'
        self.write(brain={})
        failed, calls, posts = self.sync(on_sync=lambda: self.write(brain={'readyAt': 1, 'url': url}))
        self.assertEqual((failed, calls, [e['role'] for e in posts[0]]), ([], ['sync'], ['brain']))
        self.write(brain={})
        self.assertEqual(self.sync(apply=False)[1], [])     # Trockenlauf ruft nichts auf
        self.write(promoted=False, brain={})
        self.assertEqual(self.sync(), ([], [], []))         # `up` läuft noch: nicht einmischen

    def test_endpoint_post_signs_the_exact_payload(self):
        sent = []
        class Resp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
        with unittest.mock.patch.object(w.urllib.request, 'urlopen', side_effect=lambda r, timeout: sent.append(r) or Resp()), \
                unittest.mock.patch.dict(w.os.environ, {'AI_FLEET_WORKER_SECRET': 's' * 40}):
            self.assertTrue(w.post_endpoints('https://app.example', '', [{'role': 'vis'}]))
        payload = json.loads(sent[0].data)['payload']
        stamp = sent[0].headers['X-fleet-worker-timestamp']
        self.assertEqual(sent[0].headers['X-fleet-worker-signature'],
                         hmac.new(b's' * 40, f'{stamp}|pod-endpoints|{payload}'.encode(), hashlib.sha256).hexdigest())

    def tick(self, now=1000, state=None, syncer=None, still_active=lambda *_: True, code=0, health=None):
        sp, rents, downs = self.dir / 's.json', [], []
        if state is not None:
            w.write_state(sp, state)
        w.tick('u', 't', sp, True, now, lambda *_: {'podHealth': {'roles': {'brain': health or DOWN}}},
               lambda r: rents.append(r) or code, syncer=syncer, still_active=still_active, downer=lambda r: downs.append(r) or 0)
        return rents, downs, w.read_state(sp)

    def test_role_that_failed_at_start_is_rented_again(self):
        path = self.dir / 'state.json'
        up = {'inRotation': True}
        row = {'promoted': True, 'instances': {'brain': {}}, 'failedRoles': {'song': {'at': 1000}}}
        path.write_text(json.dumps(row))
        self.assertEqual(self.tick(now=1000 + w.MIN_OUTAGE_S + 1, health=up)[0], ['song'])
        (self.dir / 's.json').unlink()
        path.write_text(json.dumps({**row, 'instances': {'brain': {}, 'song': {}}}))      # Ersatz ist gemietet
        self.assertEqual(self.tick(now=1000 + w.MIN_OUTAGE_S + 1, health=up)[0], [])
        path.write_text(json.dumps({**row, 'promoted': False}))
        self.assertEqual(self.tick(now=1000 + w.MIN_OUTAGE_S + 1, health=up)[0], [])

    def test_loading_substitute_is_not_replaced_again(self):
        self.assertEqual(self.tick()[0], ['brain'])
        rents, downs, state = self.tick(now=1000 + w.COOLDOWN_S + 1)   # lädt noch: keine zweite Miete
        self.assertEqual((rents, downs, state['pendingRents']), ([], [], {'brain': 1000}))
        rents, downs, state = self.tick(now=5000, syncer=lambda *_: ['brain', 'ears'])   # endgültiger Fehler
        self.assertEqual((downs, rents, state['pendingRents']), (['brain'], ['brain'], {'brain': 5000}))
        self.assertEqual(state['timeoutDowns'], {'brain': 1000})

    def test_failed_rent_is_retried_after_cooldown(self):
        self.assertEqual(self.tick(code=4)[2].get('pendingRents', {}), {})
        self.assertEqual(self.tick(now=1000 + w.COOLDOWN_S)[0], ['brain'])

    def test_app_idle_after_rent_deletes_the_new_instance(self):
        rents, downs, state = self.tick(still_active=lambda *_: False)
        self.assertEqual((rents, downs, state.get('pendingRents', {})), (['brain'], ['brain'], {}))

    def test_short_outage_does_not_rent(self):
        recent = {'inRotation': False, 'replacementRequestedAt': (1_800_000_000 - w.MIN_OUTAGE_S + 1) * 1000}
        self.assertEqual(self.tick(now=1_800_000_000, health=recent)[0], [])
        self.assertEqual(self.tick(now=1_800_000_001, health=recent)[0], ['brain'])

    def test_ready_substitute_leaves_pending(self):
        sp = self.dir / 's.json'
        for ok_at, expected in ((999, {'brain': 1000}), (1001, {})):
            w.write_state(sp, {'rents': {'brain': [1000]}, 'pendingRents': {'brain': 1000}})
            w.cleanup('u', 't', sp, True, 1100, fleet(health={'brain': {'lastOkAt': ok_at}}), credit_fn=lambda: 5,
                      idle_fn=lambda *_: ACTIVE, tiering=TIERING, timeout_s=1800, downer=lambda r: 0, pods=lambda c, r: 0)
            self.assertEqual(w.read_state(sp)['pendingRents'], expected)


class ReplaceRoleTests(unittest.TestCase):
    ROLES = ['brain', 'ears', 'voice', 'music', 'studio', 'audio-brain', 'song', 'vis']
    QUOTE = {'machineId': 900, 'usdPerHourIncludingDisk': 0.3, 'grossEurPerHourIncludingDisk': 0.33, 'ingressUsdPerGb': 0.001,
             'egressUsdPerGb': 0.001, 'downloadReported': 2000, 'gpu': 'RTX 4090'}

    def setUp(self):
        spec5 = importlib.util.spec_from_file_location('vp3', ROOT / 'scripts/vast-pods.py')
        self.vp = vp = importlib.util.module_from_spec(spec5)
        spec5.loader.exec_module(vp)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.items = {r: {'id': 100 + i, 'label': f'audiomonastry-vast-{r}-1', 'machineId': i, 'host': '8.8.8.8',
                          'cert': str(self.dir / 'old.crt'), 'eurPerHour': 0.5, 'readyAt': 1, 'url': 'https://8.8.8.8:1'}
                      for i, r in enumerate(self.ROLES)}
        (self.dir / 'old.crt').write_text('ALT')
        self.live = [{'id': x['id'], 'label': x['label']} for x in self.items.values()]
        self.log, self.offers, self.create = [], [({'id': 55, 'public_ipaddr': '8.8.4.4'}, self.QUOTE)], [{'success': True, 'new_contract': 777}]
        (self.dir / 'inventory.json').write_text('{}')

        def api(method, path, body=None):
            if path == '/api/v0/users/current/':
                return {'balance': 5}
            self.log.append((method, path, body))
            result = self.create.pop(0)
            if isinstance(result, Exception):
                raise result
            return result

        def destroy(ident):
            self.log.append(('destroy', ident))
            self.live = [x for x in self.live if x['id'] != ident]

        def certificate(directory, role, host):
            for name in ('n.crt', 'n.key'):
                (directory / name).write_text('NEU')
            return directory / 'n.crt', directory / 'n.key'
        for target, name, value in (
                (vp, 'api', api), (vp, 'destroy', destroy), (vp, 'certificate', certificate), (vp, 'instances', lambda: list(self.live)),
                (vp, 'verify_registry_access', lambda images: ('u', 'p')), (vp, 'attested_images', lambda args: {r: 'img@' + r for r in self.ROLES}),
                (vp, 'fresh_offer', lambda *a, **k: self.taken.append(set(a[4])) or self.offers.pop(0)),
                (vp.shared.s3lite.S3Target, 'from_r2_env', lambda *a: None), (vp.shared, 'weight_entries', lambda *a: ([], [])),
                (vp.shared, 'pod_body', lambda *a: {'env': {}}), (vp.time, 'sleep', lambda s: None)):
            patcher = unittest.mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        env = unittest.mock.patch.dict(vp.os.environ, {'AI_POD_TOKEN': 't' * 40})
        env.start()
        self.addCleanup(env.stop)
        import vast_transfer_budget
        pay = unittest.mock.patch.object(vast_transfer_budget, 'payloads', lambda e, i: {r: 10.0 for r in self.ROLES})
        pay.start()
        self.addCleanup(pay.stop)
        self.taken = []
        self.write()

    def write(self, **extra):
        (self.dir / 'state.json').write_text(json.dumps({
            'instances': self.items, 'promoted': True, 'tokenSha256': hashlib.sha256(b't' * 40).hexdigest(),
            'manifestSha256': hashlib.sha256(self.vp.shared.MANIFEST_PATH.read_bytes()).hexdigest(), **extra}))

    def state(self):
        return json.loads((self.dir / 'state.json').read_text())

    def run_cmd(self, command, role=('voice',)):
        from types import SimpleNamespace
        inventory = self.dir / 'inventory.json'
        return self.vp.run(SimpleNamespace(command=command, yes=True, state_dir=self.dir, role=list(role), images=None,
                                           transfer_inventory=inventory, image_sizes=inventory))

    def test_replaces_only_the_failed_role_while_seven_keep_running(self):
        self.assertEqual(self.run_cmd('replace'), 0)
        self.assertEqual([x[:2] for x in self.log], [('destroy', 102), ('PUT', '/api/v0/asks/55/')])
        state = self.state()
        self.assertEqual({r: i['id'] for r, i in state['instances'].items()},
                         {**{r: i['id'] for r, i in self.items.items()}, 'voice': 777})
        self.assertNotIn('readyAt', state['instances']['voice'])
        self.assertEqual((state['promoted'], state['pendingLabels']), (True, []))
        self.assertIn(2, self.taken[0])                          # nie wieder derselbe Rechner

    def test_no_deletion_before_every_guard_passed(self):
        dear = {**self.QUOTE, 'usdPerHourIncludingDisk': 9.0}
        for change, message in ((lambda: self.offers.__setitem__(0, ({'id': 1, 'public_ipaddr': '8.8.4.4'}, dear)), 'hourly ceiling'),
                                (lambda: self.live.append({'id': 5, 'label': 'fremd'}), 'unrecorded'),
                                (lambda: self.write(promoted=False), 'use up'), (lambda: self.write(tokenSha256='x'), 'AI_POD_TOKEN')):
            change()
            with self.assertRaisesRegex(RuntimeError, message):
                self.run_cmd('replace')
            self.assertEqual(self.log, [])
        with self.assertRaisesRegex(RuntimeError, 'exactly one'):
            self.run_cmd('replace', ('voice', 'brain'))

    def test_vanished_offer_uses_another_host_and_unclear_purchase_is_cleaned(self):
        self.offers.append(({'id': 56, 'public_ipaddr': '8.8.4.4'}, {**self.QUOTE, 'machineId': 901}))
        self.create.insert(0, RuntimeError('Vast API no_such_ask'))
        self.assertEqual(self.run_cmd('replace'), 0)
        self.assertIn(900, self.taken[1])
        self.assertEqual(self.state()['instances']['voice']['machineId'], 901)

        self.offers.append(({'id': 57, 'public_ipaddr': '8.8.4.4'}, {**self.QUOTE, 'machineId': 902}))
        self.live = [{'id': i['id'], 'label': i['label']} for i in self.state()['instances'].values()]
        self.log.clear()

        def lost(method, path, body=None):                       # gekauft, aber Antwort verloren
            if path == '/api/v0/users/current/':
                return {'balance': 5}
            self.live.append({'id': 999, 'label': body['label']})
            raise RuntimeError('timeout')
        with unittest.mock.patch.object(self.vp, 'api', lost), self.assertRaisesRegex(RuntimeError, 'timeout'):
            self.run_cmd('replace')
        self.assertIn(('destroy', 999), self.log)
        self.assertEqual(len(self.state()['pendingLabels']), 1)  # `down` gleicht zusätzlich ab

    def test_sync_marks_ready_writes_runtime_env_without_account_key(self):
        self.items['voice'] = {**self.items['voice'], 'id': 777}
        del self.items['voice']['readyAt']
        self.write()
        self.live = [{'id': x['id'], 'label': x['label']} for x in self.items.values()]

        def ready(item, role, *_):
            item.update(readyAt=5, url='https://8.8.4.4:4321')
            return True
        with unittest.mock.patch.object(self.vp, 'probe_role', side_effect=ready) as probe, \
                unittest.mock.patch.dict(self.vp.os.environ, {'VAST_API_KEY': 'konto-schluessel'}):
            self.assertEqual(self.run_cmd('sync'), 0)
        self.assertEqual([c.args[1] for c in probe.call_args_list], ['voice'])
        text = (self.dir / 'runtime.env').read_text()
        self.assertIn('VAST_POD_URL_VOICE=https://8.8.4.4:4321', text)
        self.assertNotIn('konto-schluessel', text)               # App-Server hält nie einen Vast-Schlüssel

    def test_sync_records_terminal_failure_and_skips_stopped_roles(self):
        for role in ('voice', 'music'):
            del self.items[role]['readyAt']
        self.write(stoppedRoles={'music': {}})
        with unittest.mock.patch.object(self.vp, 'probe_role', side_effect=RuntimeError('Terminal instance status: voice')) as probe:
            self.assertEqual(self.run_cmd('sync'), 0)
        self.assertEqual(probe.call_count, 1)
        self.assertEqual(list(self.state()['roleFailures']), ['voice'])


class SetupTests(unittest.TestCase):
    ENV = {'VAST_API_KEY': 'geheim-vast', 'VAST_APP_URL': 'https://app.invalid', 'AI_FLEET_WORKER_SECRET': 'geheim' * 8,
           'AI_POD_TOKEN': 'geheim' * 8, 'GHCR_USERNAME': 'u', 'GHCR_PASSWORD': 'geheim-ghcr', 'HF_TOKEN': 'geheim-hf'}

    def check(self, registry=None, credit=5.0, images=None, **env):
        from types import SimpleNamespace
        def verify(images):
            if registry:
                raise registry
        target = SimpleNamespace(from_r2_env=lambda: None)
        provider = SimpleNamespace(shared=SimpleNamespace(s3lite=SimpleNamespace(S3Target=target)), verify_registry_access=verify, attested_images=images or (lambda _: {}))
        with unittest.mock.patch.dict(w.os.environ, {**self.ENV, **env}):
            return w.check_setup(fetch=lambda *_: {}, credit_fn=lambda: credit, provider=provider)

    def test_reports_every_gap_without_secret_values(self):
        self.assertEqual(self.check(), [])
        self.assertEqual(self.check(GHCR_PASSWORD=''), ['GHCR_PASSWORD fehlt oder ist zu kurz'])
        self.assertIn('https', self.check(VAST_APP_URL='http://app.invalid')[0])
        problems = self.check(registry=RuntimeError('GHCR_PASSWORD is a fine-grained token'), credit=None)
        self.assertEqual(len(problems), 2)
        self.assertNotIn('geheim', ' '.join(problems))

    def test_setup_check_covers_image_proof_and_deploy_lock(self):
        stale = unittest.mock.Mock(side_effect=ValueError('stale'))
        self.assertEqual(self.check(images=stale), ['Image-Nachweis nicht prüfbar: ValueError'])
        with unittest.mock.patch.object(w, 'fleet_lock', side_effect=OSError('read-only')):
            self.assertEqual(self.check(), ['Deploy-Sperre nicht schreibbar: OSError'])

    def test_service_may_write_the_deploy_lock(self):
        unit = (ROOT / 'scripts/hetzner/systemd/audiomonastry-vast-lifecycle.service').read_text()
        self.assertIn('ProtectSystem=strict', unit)
        self.assertIn('\nReadWritePaths=/tmp\n', unit)

    def test_image_proof_works_in_a_copy_without_git(self):
        """edge-1 bekommt das Repo per rsync ohne `.git` (bring-up-fleet.sh): ohne Ersatz scheiterte dort jede Miete."""
        import shutil
        import subprocess
        import sys
        names = subprocess.check_output(['git', 'ls-files', 'services/audiomonastry-ai-runtime', 'deploy', 'scripts', '.github'], cwd=ROOT, text=True).split('\n')
        code = ("import argparse, importlib.util, pathlib, sys; root = pathlib.Path(sys.argv[1]); sys.path.insert(0, str(root / 'scripts')); "
                "spec = importlib.util.spec_from_file_location('vp', root / 'scripts/vast-pods.py'); vp = importlib.util.module_from_spec(spec); "
                "spec.loader.exec_module(vp); print(len(vp.attested_images(argparse.Namespace(images=root / 'deploy/vast/images.json'))))")
        env = {k: v for k, v in w.os.environ.items() if not k.startswith('GIT_')}
        with tempfile.TemporaryDirectory() as tmp:
            for name in filter(None, names):
                (Path(tmp) / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(ROOT / name, Path(tmp) / name)
            run = lambda: subprocess.run([sys.executable, '-B', '-c', code, tmp], capture_output=True, text=True, env=env)
            self.assertEqual(run().stdout.strip(), '8', run().stderr[-400:])
            with (Path(tmp) / 'services/audiomonastry-ai-runtime/model_manifest.json').open('a') as handle:
                handle.write(' ')
            self.assertIn('stale', run().stderr)                          # veraenderte Quelle bleibt gesperrt

    def test_unreachable_app_is_a_hint_but_a_refused_token_is_an_error(self):
        import urllib.error
        from types import SimpleNamespace
        provider = SimpleNamespace(shared=SimpleNamespace(s3lite=SimpleNamespace(S3Target=SimpleNamespace(from_r2_env=lambda: None))),
                                   verify_registry_access=lambda _: None, attested_images=lambda _: {})

        def check(error):
            with unittest.mock.patch.dict(w.os.environ, self.ENV):
                return w.check_setup(fetch=unittest.mock.Mock(side_effect=error), credit_fn=lambda: 5.0, provider=provider)
        self.assertEqual(check(urllib.error.URLError('refused')), [])     # edge-1 ist vor app-1 fertig
        self.assertIn('HTTP 401', check(urllib.error.HTTPError('u', 401, 'x', {}, None))[0])

    def test_externally_deleted_fleet_is_reset_instead_of_rented_again(self):
        with tempfile.TemporaryDirectory() as root:
            root, calls = Path(root), []
            path = root / 'lifecycle-worker.json'
            fleet = {'promoted': True, 'instances': {'voice': {'id': 7}, 'music': {'id': 8}}}
            reset = lambda live, apply=True: w.reset_gone_fleet(path, apply, lambda: [{'id': i} for i in live],
                                                                lambda role: calls.append(role) or 0)
            self.assertFalse(reset([]))                                   # keine Flotte verbucht
            (root / 'state.json').write_text(json.dumps({**fleet, 'promoted': False}))
            self.assertFalse(reset([]))                                   # `up` läuft gerade
            (root / 'state.json').write_text(json.dumps(fleet))
            w.write_state(path, {'rents': {'voice': [1]}, 'idleStops': {'music': 2}, 'pendingRents': {'voice': 1}})
            self.assertFalse(reset([8]))                                  # nur eine Rolle weg: normale Ersatzmiete
            self.assertTrue(reset([99], apply=False))
            self.assertEqual(calls, [])
            self.assertTrue(reset([99]))
            self.assertEqual(calls, [None])
            self.assertEqual(w.read_state(path), {'rents': {'voice': [1]}})

    def test_registry_access_refuses_fine_grained_token_before_any_request(self):
        vp = w._vast_pods()
        with unittest.mock.patch.dict(vp.os.environ, {'GHCR_USERNAME': 'u', 'GHCR_PASSWORD': 'github_pat_x'}):
            with self.assertRaisesRegex(RuntimeError, 'classic'):
                vp.verify_registry_access({})

    def test_installer_is_dry_run_by_default_and_refuses_other_nodes(self):
        import os
        import subprocess
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            env_file, unit = root / 'worker.env', root / 'units/audiomonastry-vast-lifecycle.service'
            env = {**os.environ, 'LIFECYCLE_HOST': 'audiomonastry-edge-1', 'LIFECYCLE_ENV_FILE': str(env_file), 'LIFECYCLE_UNIT_DIR': str(root / 'units'),
                   'LIFECYCLE_APP_DIR': str(root / 'app'), 'LIFECYCLE_SKIP_SYSTEMD': '1'}
            run = lambda *a: subprocess.run(['bash', str(ROOT / 'scripts/hetzner/install-vast-lifecycle-worker.sh'), *a],
                                            env=env, capture_output=True, text=True).returncode
            self.assertEqual(run(), 2)
            env_file.write_text('VAST_API_KEY=x\n')
            self.assertEqual(run('--aply'), 2)
            self.assertFalse(unit.exists())
            self.assertEqual(run(), 0)
            self.assertEqual(env_file.stat().st_mode & 0o777, 0o600)
            self.assertIn(f'{ROOT}/scripts/vast-lifecycle-worker.py\n', unit.read_text())
            self.assertEqual(run('--apply'), 0)
            self.assertIn('vast-lifecycle-worker.py --apply\n', unit.read_text())
            (root / 'app').mkdir()                               # Flotten-Knoten: nur edge-1 darf den Schlüssel halten
            self.assertEqual(run(), 0)
            for host in ('audiomonastry-app-1', 'audiomonastry-sfu-1', 'audiomonastry-media-1'):
                env['LIFECYCLE_HOST'] = host
                self.assertEqual(run(), 3)


if __name__ == '__main__':
    unittest.main()
