"""Ein defektes Modell darf die uebrigen Modelle der Rolle nicht am Laden hindern (Miete 2026-12-26: studio)."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from model_manager import ModelManager  # noqa: E402
from registry import load_manifest  # noqa: E402


class PreloadIsolationTests(unittest.TestCase):
    def test_other_models_load_and_the_reason_is_kept(self):
        manager = ModelManager()
        manager.configure(load_manifest('studio'))

        def loader(model_id, _definition):
            if model_id == 'sonicmaster':
                raise ValueError('kaputt')
            return object()

        manager.set_loader(loader)
        manager.preload()
        self.assertFalse(manager.is_loaded('sonicmaster'))
        self.assertIn('ValueError: kaputt', manager._errors['sonicmaster'])
        self.assertTrue(manager.is_loaded('bs-roformer-sw-6stem'))
        self.assertTrue(manager.is_loaded('mvsep-mega-53'))


if __name__ == '__main__':
    unittest.main()
