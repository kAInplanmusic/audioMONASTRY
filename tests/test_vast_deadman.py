"""Toten-Mann-Schalter: Entscheidung, Kontaktprüfung und Löschweg ohne echte Vast-Aufrufe."""
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/vast-deadman.py'
spec = importlib.util.spec_from_file_location('deadman', SCRIPT)
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)

GRACE, IDLE, T0 = 45 * 60, 30 * 60, 1_000_000.0


class Provider:
    PREFIX = 'audiomonastry-vast-'

    def __init__(self, labels, stuck=(), broken=False):
        self.items = [{'id': i, 'label': label} for i, label in enumerate(labels, 1)]
        self.stuck, self.broken, self.destroyed = set(stuck), broken, []

    def instances(self):
        if self.broken:
            raise RuntimeError('Vast API HTTP 500')
        return list(self.items)

    def destroy(self, ident):
        self.destroyed.append(ident)
        if ident in self.stuck:
            raise RuntimeError('boom')
        self.items = [x for x in self.items if x['id'] != ident]


class DecideTests(unittest.TestCase):
    def test_active_app_is_never_deleted(self):
        state = {'instancesSince': 1, 'lastContact': 1, 'idleSince': 1}
        doomed, _, new = d.decide(state, ('active', 10 ** 6), T0, GRACE, IDLE)
        self.assertFalse(doomed)
        self.assertNotIn('idleSince', new)

    def test_silence_deletes_exactly_after_grace(self):
        state = {'instancesSince': T0 - 9999, 'lastContact': T0}
        self.assertFalse(d.decide(state, None, T0 + GRACE - 1, GRACE, IDLE)[0])
        self.assertTrue(d.decide(state, None, T0 + GRACE, GRACE, IDLE)[0])

    def test_cold_start_without_any_contact_gets_full_grace(self):
        doomed, _, state = d.decide({}, None, T0, GRACE, IDLE)
        self.assertFalse(doomed)
        self.assertFalse(d.decide(state, None, T0 + GRACE - 1, GRACE, IDLE)[0])
        self.assertTrue(d.decide(state, None, T0 + GRACE, GRACE, IDLE)[0])

    def test_old_contact_does_not_shorten_grace_of_new_fleet(self):
        state = {'instancesSince': T0, 'lastContact': T0 - 86400}
        self.assertFalse(d.decide(state, None, T0 + 60, GRACE, IDLE)[0])

    def test_idle_app_is_second_line_only(self):
        _, _, state = d.decide({'instancesSince': T0 - 86400}, ('idle', IDLE), T0, GRACE, IDLE)
        self.assertFalse(d.decide(state, ('idle', IDLE + GRACE - 1), T0 + GRACE - 1, GRACE, IDLE)[0])
        self.assertTrue(d.decide(state, ('idle', IDLE + GRACE), T0 + GRACE, GRACE, IDLE)[0])

    def test_fresh_fleet_next_to_long_idle_app_survives(self):
        self.assertFalse(d.decide({}, ('idle', 10 ** 6), T0, GRACE, IDLE)[0])

    def test_future_or_broken_timestamps_do_not_disable_the_switch(self):
        state = {'instancesSince': T0 + 10 ** 9, 'lastContact': float('nan')}
        _, _, state = d.decide(state, None, T0, GRACE, IDLE)
        self.assertEqual(state['instancesSince'], T0)
        self.assertTrue(d.decide(state, None, T0 + GRACE, GRACE, IDLE)[0])


class Response(io.BytesIO):
    def __init__(self, body, status=200):
        super().__init__(body)
        self.status = status


class Opener:
    def __init__(self, response):
        self.response, self.request = response, None

    def open(self, request, timeout):
        self.request = request
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


class ProbeTests(unittest.TestCase):
    def probe(self, response):
        self.opener = Opener(response)
        return d.probe_app('https://app.example/', 'tok', 30, opener=self.opener)

    def test_only_a_valid_verdict_is_contact(self):
        self.assertEqual(self.probe(Response(b'{"verdict":"active","activityAgeSec":2}')), ('active', 2.0))
        self.assertEqual(self.opener.request.full_url, 'https://app.example/api/idle-signal?thresholdSec=1800')
        for bad in (Response(b'<html>Parkseite</html>'), Response(b'{}'), Response(b'[]'), Response(b'{"verdict":"unknown"}'),
                    Response(b'{"verdict":"active"}', 401), OSError('tls')):
            self.assertIsNone(self.probe(bad))

    def test_field_names_match_the_server_response(self):
        source = (ROOT / 'server/idleSignal.ts').read_text()
        body = source[source.index('export function summarizeIdleResult'):]
        for field in ('verdict:', 'activityAgeSec: seconds('):
            self.assertIn(field, body)

    def test_missing_idle_age_never_counts_as_long_idle(self):
        self.assertEqual(self.probe(Response(b'{"verdict":"idle"}')), ('idle', 0.0))


class TickTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'sub' / 'state.json'
        self.alerts = []

    def tick(self, provider, contact, now, apply=True):
        return d.tick(provider, lambda: contact, self.path, apply, GRACE, IDLE, now=now,
                      sweeper=lambda p: d.sweep(p, sleep=lambda _: None), alerter=self.alerts.append)

    def test_deletes_by_prefix_including_hedges_and_leaves_foreign_instances(self):
        p = Provider(['audiomonastry-vast-brain-1', 'audiomonastry-vast-ears-hedge-1',
                      'fremd', None])
        self.assertEqual(self.tick(p, None, T0), 0)
        self.assertEqual(p.destroyed, [])
        self.assertEqual(self.tick(p, None, T0 + GRACE), 0)
        self.assertEqual([x['label'] for x in p.items], ['fremd', None])
        self.assertEqual(json.loads(self.path.read_text()), {})
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_dry_run_never_deletes(self):
        p = Provider(['audiomonastry-vast-brain-1'])
        self.tick(p, None, T0, apply=False)
        self.assertEqual(self.tick(p, None, T0 + GRACE, apply=False), 0)
        self.assertEqual(p.destroyed, [])

    def test_unconfirmed_deletion_is_loud_and_retried(self):
        p = Provider(['audiomonastry-vast-brain-1', 'audiomonastry-vast-ears-1'], stuck=[1])
        self.tick(p, None, T0)
        self.assertEqual(self.tick(p, None, T0 + GRACE), 4)
        self.assertEqual(len(p.items), 1)      # die andere Instanz ist trotzdem weg
        self.assertIn('NICHT bestätigt', self.alerts[-1])
        p.stuck.clear()
        self.assertEqual(self.tick(p, None, T0 + GRACE + 60), 0)
        self.assertEqual(p.items, [])

    def test_unreadable_inventory_keeps_timer_and_fails(self):
        self.tick(Provider(['audiomonastry-vast-brain-1']), None, T0)
        before = self.path.read_text()
        self.assertEqual(self.tick(Provider([], broken=True), None, T0 + 60), 3)
        self.assertEqual(self.path.read_text(), before)

    def test_unwritable_state_fails_instead_of_waiting_forever(self):
        self.path.parent.write_text('keine Mappe')
        self.assertEqual(self.tick(Provider(['audiomonastry-vast-brain-1']), None, T0), 3)

    def test_empty_inventory_resets_grace_for_next_fleet(self):
        self.tick(Provider(['audiomonastry-vast-brain-1']), None, T0)
        self.tick(Provider([]), None, T0 + 60)
        p = Provider(['audiomonastry-vast-brain-2'])
        self.assertEqual(self.tick(p, None, T0 + GRACE + 60), 0)
        self.assertEqual(p.destroyed, [])


class ConfigTests(unittest.TestCase):
    def run_script(self, **extra):
        env = {k: v for k, v in os.environ.items() if not k.startswith(('VAST_', 'DEADMAN_'))}
        return subprocess.run([sys.executable, str(SCRIPT)], env={**env, **extra}, capture_output=True, text=True)

    def test_refuses_missing_values_http_and_short_grace_without_leaking(self):
        self.assertEqual(self.run_script().returncode, 2)
        base = {'VAST_API_KEY': 'geheim-1', 'VAST_APP_URL': 'https://app.invalid', 'DEADMAN_SCRAPE_TOKEN': 'geheim-2'}
        for bad in ({'VAST_APP_URL': 'http://app.invalid'}, {'DEADMAN_GRACE_MINUTES': '5'}, {'DEADMAN_GRACE_MINUTES': 'nan'}):
            result = self.run_script(**{**base, **bad})
            self.assertEqual(result.returncode, 2, result.stderr)
            self.assertNotIn('geheim', result.stdout + result.stderr)

    def test_unit_runs_with_apply_and_retries_within_minutes(self):
        unit = (ROOT / 'scripts/hetzner/systemd/audiomonastry-vast-deadman.service').read_text()
        self.assertIn('vast-deadman.py --apply', unit)
        self.assertNotIn('--apply', (ROOT / 'scripts/hetzner/systemd/audiomonastry-vast-deadman.timer').read_text())

    def test_installer_refuses_fleet_nodes_and_incomplete_env(self):
        installer = ROOT / 'scripts/hetzner/install-vast-deadman.sh'
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            env_file = root / 'deadman.env'
            env = {**os.environ, 'DEADMAN_ENV_FILE': str(env_file), 'DEADMAN_UNIT_DIR': str(root / 'units'),
                   'DEADMAN_APP_DIR': str(root / 'app'), 'DEADMAN_SKIP_SYSTEMD': '1'}
            run = lambda: subprocess.run(['bash', str(installer)], env=env, capture_output=True, text=True)
            self.assertEqual(run().returncode, 2)
            env_file.write_text('VAST_API_KEY=geheim\nVAST_APP_URL=https://app.invalid\nDEADMAN_SCRAPE_TOKEN=\n')
            self.assertEqual(run().returncode, 2)
            env_file.write_text('VAST_API_KEY=geheim\nVAST_APP_URL=https://app.invalid\nDEADMAN_SCRAPE_TOKEN=tok\n')
            result = run()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertNotIn('geheim', result.stdout + result.stderr)
            self.assertEqual(env_file.stat().st_mode & 0o777, 0o600)
            self.assertTrue((root / 'units/audiomonastry-vast-deadman.timer').is_file())
            (root / 'app').mkdir()
            self.assertEqual(run().returncode, 3)

    def test_default_grace_is_longer_than_cold_start(self):
        self.assertGreater(d.DEFAULT_GRACE_MIN, d.min_grace_minutes())


if __name__ == '__main__':
    unittest.main()
