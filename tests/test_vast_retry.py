"""TODO 2.2: Retry je Rolle (destroy + Neumiete, max. 3 Versuche, Backoff, maskierte Diagnose). Nur gemockte Vast-API."""
import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
spec = importlib.util.spec_from_file_location('vast_retry_pods', ROOT / 'scripts/vast-pods.py')
vast = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vast)
import vast_retry  # noqa: E402


class HelperTests(unittest.TestCase):
    def test_attempts_are_bounded_to_three(self):
        self.assertEqual(3, vast_retry.max_attempts({}))
        self.assertEqual(2, vast_retry.max_attempts({'VAST_RETRY_MAX_ATTEMPTS': '2'}))
        for bad in ('0', '4'):
            with self.assertRaises(RuntimeError):
                vast_retry.max_attempts({'VAST_RETRY_MAX_ATTEMPTS': bad})

    def test_attempt_timeout_default_and_bounds(self):
        self.assertEqual(600.0, vast_retry.attempt_timeout_seconds({}))
        self.assertEqual(0.0, vast_retry.attempt_timeout_seconds({'VAST_RETRY_ATTEMPT_SECONDS': '0'}))
        with self.assertRaises(RuntimeError):
            vast_retry.attempt_timeout_seconds({'VAST_RETRY_ATTEMPT_SECONDS': '30'})

    def test_backoff_is_exponential_and_capped(self):
        self.assertEqual([15.0, 30.0, 60.0, 120.0, 120.0], [vast_retry.backoff_seconds(n) for n in range(1, 6)])

    def test_mask_secrets_hides_keys_tokens_and_urls(self):
        env = {'VAST_API_KEY': 'supersecretkey123', 'AI_POD_TOKEN': 'pod-token-abcdef', 'HOME': '/root'}
        text = ('failed supersecretkey123 Authorization: Bearer pod-token-abcdef at https://x.example/a?sig=1 '
                'id ' + 'a' * 40 + ' in /root')
        masked = vast_retry.mask_secrets(text, env)
        for leak in ('supersecretkey123', 'pod-token-abcdef', 'https://', 'a' * 40):
            self.assertNotIn(leak, masked)
        self.assertIn('/root', masked)


class WaitReadyRetryTests(unittest.TestCase):
    """Echte wait_ready() mit gesteuertem probe_role, gemocktem destroy und gemockter Ersatzmiete."""

    def run_scenario(self, script, attempts=3, timeout=0.0, replace_ok=True, hard=1000.0 + 1800, more=None, role_limit=None, live=()):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = Path(tmp.name)
        (d / 'c.pem').write_text('x')
        state = {'startedAt': 1000.0, 'instances': {'voice': {'id': 1, 'host': 'h1', 'cert': str(d / 'c.pem'), 'machineId': 10},
                                                   **{r: {**item, 'cert': str(d / 'c.pem')} for r, item in (more or {}).items()}}}
        clock = {'now': 1000.0}
        destroyed, rented, logs = [], [], []
        steps = {ident: list(s) for ident, s in script.items()}

        def fake_probe(item, role, live, token, models, expected, grace):
            seq = steps[item['id']]
            step = seq.pop(0) if len(seq) > 1 else seq[0]
            if isinstance(step, Exception):
                raise step
            if step:
                item['url'] = 'https://' + item['host']
            return step

        def fake_rent(role):
            if not replace_ok:
                return
            ident = len(rented) + 2
            rented.append(ident)
            state.setdefault('hedges', {})[role] = {'id': ident, 'host': 'h%d' % ident, 'cert': str(d / 'c.pem'), 'machineId': ident * 10}

        retry = vast_retry.RoleRetry(attempts=attempts, timeout=timeout)
        with patch.object(vast, 'probe_role', side_effect=fake_probe), patch.object(vast, 'instances', return_value=list(live)), \
                patch.object(vast, 'destroy', side_effect=lambda ident: destroyed.append(ident)), \
                patch.object(vast, 'enforce_vis_encoder', lambda *a, **k: None), \
                patch.object(vast, 'private_write', side_effect=lambda p, v: Path(p).write_text(v)), \
                patch.object(vast.time, 'time', lambda: clock['now']), \
                patch.object(vast.time, 'sleep', lambda s: clock.__setitem__('now', clock['now'] + 10)), \
                patch('builtins.print', side_effect=lambda *a, **k: logs.append(' '.join(str(x) for x in a))), \
                patch.dict(os.environ, {'VAST_API_KEY': 'verysecretvastkey', 'AI_POD_TOKEN': 't' * 40}):
            try:
                code = vast.wait_ready(state, d, d / 's.json', 't', {}, {r: [] for r in state['instances']}, {r: 1 for r in state['instances']}, hard,
                                       soft_deadline=hard, replace=lambda role: vast.replace_role(state, d / 's.json', d, role, fake_rent),
                                       retry=retry, role_limit=role_limit)
                error = None
            except RuntimeError as exc:
                code, error = None, str(exc)
        self.runtime_env = (d / 'runtime.env').read_text() if (d / 'runtime.env').exists() else ''
        return state, destroyed, rented, code, error, logs, clock['now']

    def test_ready_failure_destroys_and_rents_a_replacement_after_backoff(self):
        state, destroyed, rented, code, error, logs, now = self.run_scenario(
            {1: [RuntimeError('Terminal model readiness failure: voice (DISK_FULL)')], 2: [False, True]})
        self.assertEqual(0, code, error)
        self.assertEqual([1], destroyed)
        self.assertEqual([2], rented)
        self.assertEqual(2, state['instances']['voice']['id'])
        self.assertEqual(1, len(state['retryHistory']))
        self.assertTrue(any('"backoffSeconds": 15.0' in line for line in logs))

    def test_gives_up_after_three_attempts(self):
        dead = RuntimeError('Terminal model readiness failure: voice verysecretvastkey')
        state, destroyed, rented, code, error, logs, now = self.run_scenario({1: [dead], 2: [dead], 3: [dead], 4: [True]})
        self.assertIsNone(code)
        self.assertIn('failed after 3 attempts', error)
        self.assertEqual([1, 2], destroyed)        # dritte Instanz wird vom Aufraeumen in run() entfernt
        self.assertEqual([2, 3], rented)
        self.assertNotIn('verysecretvastkey', error + ''.join(logs) + json.dumps(state))

    def test_timeout_triggers_replacement(self):
        state, destroyed, rented, code, error, logs, now = self.run_scenario({1: [False], 2: [False, True]}, timeout=120.0)
        self.assertEqual(0, code, error)
        self.assertEqual([1], destroyed)
        self.assertIn('ready timeout', state['retryHistory'][0]['reason'])

    def test_refused_replacement_stops_immediately(self):
        state, destroyed, rented, code, error, logs, now = self.run_scenario(
            {1: [RuntimeError('Terminal instance status: voice (exited)')]}, replace_ok=False)
        self.assertIsNone(code)
        self.assertIn('Retry replacement not rented', error)
        self.assertEqual([], rented)

    def test_cold_start_abort_stays_in_charge(self):
        state, destroyed, rented, code, error, logs, now = self.run_scenario({1: [False]}, timeout=0.0, hard=1000.0 + 120)
        self.assertIsNone(code)
        self.assertIn('Cold-start target exceeded', error)

    def test_ready_role_that_dies_is_replaced_instead_of_waiting_forever(self):
        dead = RuntimeError('Terminal instance status: voice (exited)')
        other = {'id': 9, 'host': 'h9', 'cert': 'x', 'machineId': 90}
        state, destroyed, rented, code, error, logs, now = self.run_scenario(
            {1: [True, dead], 2: [True], 9: [False, False, False, False, False, True]}, more={'ears': other})
        self.assertEqual((0, [1], [2]), (code, destroyed, rented), error)

    def test_ready_role_that_stops_answering_ends_at_the_hard_limit(self):
        other = {'id': 9, 'host': 'h9', 'cert': 'x', 'machineId': 90}
        state, destroyed, rented, code, error, logs, now = self.run_scenario(
            {1: [True, False], 9: [False, True]}, hard=1000.0 + 300, more={'ears': other})
        self.assertIsNone(code)
        self.assertIn('abort_hard', error)

    def operation(self, script, **kwargs):
        other = {'id': 9, 'host': 'h9', 'cert': 'x', 'machineId': 90}
        return self.run_scenario({**script, 9: [False, True]}, more={'ears': other}, role_limit=600.0, **kwargs)

    def test_operation_gate_gives_up_only_the_failed_role(self):
        dead = RuntimeError('Terminal model readiness failure: voice verysecretvastkey')
        state, destroyed, rented, code, error, logs, now = self.operation({1: [dead], 2: [dead], 3: [dead]})
        self.assertEqual(0, code, error)
        self.assertEqual((['ears'], [1, 2, 3]), (sorted(state['instances']), destroyed))
        self.assertIn('failed after 3 attempts', state['failedRoles']['voice']['reason'])
        self.assertTrue(state['promoted'])
        self.assertNotIn('VAST_POD_URL_VOICE', self.runtime_env)
        self.assertIn('VAST_POD_URL_EARS', self.runtime_env)
        self.assertNotIn('verysecretvastkey', ''.join(logs) + json.dumps(state))

    def test_operation_gate_has_a_deadline_per_role_and_survives_a_refused_replacement(self):
        state, destroyed, rented, code, error, logs, now = self.operation({1: [False]}, hard=1000.0 + 60)
        self.assertEqual((0, [1], ['voice']), (code, destroyed, sorted(state['failedRoles'])), error)
        self.assertLess(now, 1000.0 + 700)                  # gemeinsame Frist (60 s) gilt hier nicht, die eigene (600 s) schon
        state, destroyed, rented, code, error, logs, now = self.operation(
            {1: [RuntimeError('Terminal instance status: voice (exited)')]}, replace_ok=False)
        self.assertEqual((0, ['ears']), (code, sorted(state['instances'])), error)

    def test_operation_gate_fails_when_no_role_is_left_or_deletion_is_unconfirmed(self):
        dead = RuntimeError('Terminal instance status: voice (exited)')
        state, destroyed, rented, code, error, logs, now = self.run_scenario({1: [dead]}, replace_ok=False, role_limit=600.0)
        self.assertIsNone(code)
        self.assertIn('No role became ready', error)
        state, destroyed, rented, code, error, logs, now = self.operation({1: [dead]}, replace_ok=False, live=[{'id': 1}])
        self.assertIsNone(code)
        self.assertIn('deletion not confirmed', error)

    def test_gate_names_are_checked(self):
        for value, expected in ((None, False), ('', False), ('test', False), ('operation', True)):
            with patch.dict(os.environ, {} if value is None else {'VAST_FLEET_GATE': value}):
                if value is None:
                    os.environ.pop('VAST_FLEET_GATE', None)
                self.assertIs(expected, vast.operation_gate())
        with patch.dict(os.environ, {'VAST_FLEET_GATE': 'locker'}), self.assertRaises(RuntimeError):
            vast.operation_gate()

    def test_failed_machine_is_excluded_for_the_replacement(self):
        state, destroyed, rented, code, error, logs, now = self.run_scenario(
            {1: [RuntimeError('Terminal instance status: voice (exited)')], 2: [True]})
        self.assertEqual(0, code)
        self.assertEqual('voice', vast.DENIED_MACHINES.get(10))


if __name__ == '__main__':
    unittest.main()
