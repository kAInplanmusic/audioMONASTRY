"""Miete 2026-12-26: ein verschwundener Host darf eine Rolle nicht bis zum Zeitlimit blockieren."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest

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


if __name__ == '__main__':
    unittest.main()
