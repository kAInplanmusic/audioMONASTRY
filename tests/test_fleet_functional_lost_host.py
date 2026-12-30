"""Miete 2026-12-26: ein verschwundener Host darf eine Rolle nicht bis zum Zeitlimit blockieren."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('fft', ROOT / 'scripts/production/fleet-functional-test.py')
fft = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fft)


class LostHost(unittest.TestCase):
    def wait(self, live, names):
        run = SimpleNamespace(minute=lambda: 1.0, remaining=lambda: 600, log=lambda **_k: None, secrets=[])
        destroyed = []
        vast = SimpleNamespace(destroy=destroyed.append, provider_failure=lambda _i: None)
        row = {}
        with self.assertRaises(fft.CheckFailed):
            fft.first_ready(run, vast, 'song', [(n, {'id': i}) for i, n in enumerate(names, 1)], live, row)
        return [entry['host'] for entry in row['timeline']], destroyed

    def test_single_lost_host_fails_at_once(self):
        self.assertEqual((['erst'], []), self.wait({'1': {'actual_status': 'geloescht'}}, ['erst']))

    def test_second_host_continues_after_first_is_lost(self):
        hosts, _ = self.wait({'1': {'actual_status': 'geloescht'}, '2': {'actual_status': 'exited'}}, ['erst', 'zweit'])
        self.assertEqual(['erst', 'zweit'], hosts)


class SilentHost(unittest.TestCase):
    """Lauf 52828059652: Container laeuft, der Port oeffnet nie -> nicht bis zum Zeitlimit bezahlen."""
    def wait(self, names, answers_after=None):
        clock = {'now': 0.0}

        class Pod:
            def __init__(self, *_args):
                pass

            def request(self, *_a, **_k):
                if answers_after is None or clock['now'] < answers_after:
                    raise ConnectionRefusedError
                return 200, {}
        run = SimpleNamespace(minute=lambda: clock['now'] / 60, remaining=lambda: 1800 - clock['now'], log=lambda **_k: None, secrets=[])
        destroyed = []
        vast = SimpleNamespace(destroy=destroyed.append, provider_failure=lambda _i: None)
        live = {str(i): {'actual_status': 'running', 'ports': {'8000/tcp': [{'HostPort': '1'}]}} for i in range(1, len(names) + 1)}
        cands = [(n, {'id': i, 'host': '1.2.3.4', 'cert': 'x'}) for i, n in enumerate(names, 1)]
        with patch.object(fft, 'Pod', Pod), patch.object(fft, 'forward'), patch.object(fft.time, 'time', lambda: clock['now']), \
                patch.object(fft.time, 'sleep', lambda s: clock.__setitem__('now', clock['now'] + s)):
            try:
                return fft.first_ready(run, vast, 'ears', cands, live, {})[2], clock['now'], destroyed
            except fft.CheckFailed as exc:
                return str(exc), clock['now'], destroyed

    def test_two_silent_hosts_end_after_the_limit(self):
        outcome, seconds, destroyed = self.wait(['erst', 'zweit'])
        self.assertIn('antwortet aber', outcome)
        self.assertLess(seconds, fft.SILENT_LIMIT_SECONDS + 30)
        self.assertEqual([1], destroyed)

    def test_slow_but_answering_host_still_wins(self):
        self.assertEqual('ready', self.wait(['erst'], answers_after=480)[0])


class VisWithoutNvenc(unittest.TestCase):
    def run_vis(self, nvenc):
        answers = {'https://9.9.9.%d:1' % i: ok for i, ok in nvenc.items()}

        class FakePod:
            def __init__(self, _run, _role, url, _cert):
                self.url = url

            def request(self, path, timeout=0):
                return 200, ({'nvenc': answers[self.url]} if path == '/visual/capabilities' else {'status': 'ready'})
        run = SimpleNamespace(minute=lambda: 1.0, remaining=lambda: 600, log=lambda **_k: None, secrets=[])
        destroyed, row = [], {}
        vast = SimpleNamespace(destroy=destroyed.append, provider_failure=lambda _i: None)
        live = {str(i): {'actual_status': 'running', 'ports': {'8000/tcp': [{'HostPort': '1'}]}} for i in nvenc}
        with patch.object(fft, 'Pod', FakePod), patch.object(fft, 'forward', lambda *_a: None), patch.object(fft.time, 'sleep', lambda _s: None):
            item, _, outcome = fft.first_ready(run, vast, 'vis', [('host%d' % i, {'id': i, 'host': '9.9.9.%d' % i, 'cert': ''}) for i in nvenc], live, row)
        return item['id'], outcome, destroyed

    def test_second_host_wins_when_first_cannot_encode(self):
        self.assertEqual((2, 'ready', [1]), self.run_vis({1: False, 2: True}))

    def test_last_host_is_still_tested(self):
        self.assertEqual((1, 'ready', []), self.run_vis({1: False}))


class Usage(unittest.TestCase):
    """TODO 4.5: Speicherspitze und Kosten je Rolle stehen im Bericht; ein Ausfall kippt die Rolle nicht."""
    STATUS = b'{"podUsage":{"roles":[{"pod":"ears","busyMs":1},{"pod":"voice","jobs":{"ok":3,"failed":0},"busyMs":9000,"eurPerHour":0.5,"busyCostEur":0.00125,"vram":null}]}}'

    def test_reports_peak_and_cost(self):
        sent = []

        def request(path, payload=None, timeout=0):
            sent.append((path, payload))
            return 200, {'gpu': {'gpuVisible': True, 'usedMb': 20000, 'totalMb': 48000}, 'load': {'running': True, 'peakMb': 31000, 'sampleCount': 90, 'avgUtilizationPercent': 41.5, 'peakUtilizationPercent': 98.0}}
        pod = SimpleNamespace(request=request)
        with patch.object(fft, 'app_call', lambda *_a, **_k: (200, {}, self.STATUS)):
            fft.vram_window(pod)
            facts = fft.usage_facts(None, 'voice', pod)
        self.assertEqual('start', sent[0][1]['action'])
        self.assertIsNone(sent[1][1])      # lesen beendet das Fenster nicht
        self.assertEqual({'usedMb': 20000, 'totalMb': 48000, 'peakMb': 31000, 'gpuLoadAvgPercent': 41.5, 'gpuLoadPeakPercent': 98.0, 'samples': 90}, facts['vram'])
        self.assertEqual({'jobs': {'ok': 3, 'failed': 0}, 'busyMs': 9000, 'eurPerHour': 0.5, 'busyCostEur': 0.00125}, facts['app'])

    def test_failure_is_no_finding(self):
        def down(*_a, **_k):
            raise OSError('weg')
        pod = SimpleNamespace(request=down)
        with patch.object(fft, 'app_call', down):
            fft.vram_window(pod)
            self.assertEqual({}, fft.usage_facts(None, 'voice', pod))


if __name__ == '__main__':
    unittest.main()
