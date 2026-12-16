"""Lifecycle-Worker: Entscheidung, Abkühlzeit, Tageslimit, Trockenlauf."""
import importlib.util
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


if __name__ == '__main__':
    unittest.main()
