"""TODO 4.1: Pause und Aufwachen je Rolle messen, ohne das Ergebnis des Funktionstests zu beruehren."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('fft_resume', ROOT / 'scripts/production/fleet-functional-test.py')
fft = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fft)
podspec = importlib.util.spec_from_file_location('vast_pods_resume', ROOT / 'scripts/vast-pods.py')
pods = importlib.util.module_from_spec(podspec)
podspec.loader.exec_module(pods)


class MeasureResume(unittest.TestCase):
    def measure(self, gets_gpu=True, budget=1000):
        clock = {'now': 0.0}
        live = {'7': {'intended_status': 'running', 'actual_status': 'running'}}
        calls, urls, events = [], [], []

        def state(ident, target):
            calls.append((ident, target))
            events.append((clock['now'] + (6 if target == 'stopped' else 20), target))

        def sleep(seconds):
            clock['now'] += seconds
            for due, target in list(events):
                if clock['now'] < due:
                    continue
                events.remove((due, target))
                if target == 'stopped':
                    live['7'] = {'intended_status': 'stopped', 'actual_status': 'exited'}
                elif gets_gpu:
                    live['7'] = {'actual_status': 'running', 'ports': {'8000/tcp': [{'HostPort': '4711'}]}, 'at': clock['now']}

        class FakePod:
            def __init__(self, _run, _role, url, _cert):
                urls.append(url)

            def request(self, _path, timeout):
                if clock['now'] < live['7']['at'] + 30:
                    raise ConnectionRefusedError
                return 200, {}
        run = SimpleNamespace(remaining=lambda: budget - clock['now'], log=lambda **_k: None, secrets=[])
        vast = SimpleNamespace(set_instance_state=state, is_stopped=pods.is_stopped)
        row = {'passed': True}
        with patch.object(fft.time, 'sleep', sleep), patch.object(fft.time, 'time', lambda: clock['now']), patch.object(fft, 'Pod', FakePod):
            fft.measure_resume(run, vast, {'id': 7, 'host': '1.2.3.4', 'cert': 'x'}, live, row, 'song')
        return row, calls, urls

    def test_measures_pause_container_and_ready_on_the_new_port(self):
        row, calls, urls = self.measure()
        self.assertEqual([('7', 'stopped'), ('7', 'running')], calls)
        self.assertEqual({'pausedAfterSeconds': 6, 'containerSeconds': 20, 'readySeconds': 50}, row['resume'])
        self.assertEqual(['https://1.2.3.4:4711'], urls)

    def test_lost_gpu_is_reported_but_changes_no_verdict(self):
        row, _calls, _urls = self.measure(gets_gpu=False)
        self.assertIn('GPU nicht zurueckbekommen', row['resume']['error'])
        self.assertTrue(row['passed'])

    def test_only_on_demand_roles_without_value_are_paused(self):
        fleet = {'pods': [{'role': 'voice', 'tiering': {'startMode': 'on-demand', 'measuredReadySeconds': None}},
                          {'role': 'song', 'tiering': {'startMode': 'on-demand', 'measuredReadySeconds': 44}},
                          {'role': 'brain', 'tiering': {'startMode': 'always-on', 'measuredReadySeconds': None}}]}
        self.assertEqual(['voice'], [r for r in ('voice', 'song', 'brain', 'vis') if fft.unmeasured(fleet, r)])

    def test_short_rental_time_skips_the_pause(self):
        row, calls, _urls = self.measure(budget=200)
        self.assertEqual([], calls)
        self.assertIn('skipped', row['resume'])


if __name__ == '__main__':
    unittest.main()
