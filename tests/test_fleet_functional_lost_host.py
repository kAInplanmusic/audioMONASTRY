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


if __name__ == '__main__':
    unittest.main()
