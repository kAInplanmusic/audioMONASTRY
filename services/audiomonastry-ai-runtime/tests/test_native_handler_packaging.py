"""Native Vast overlays must ship the audio/LLM module and its consumers together."""
from pathlib import Path
import shlex
import unittest

ROOT = Path(__file__).resolve().parents[1]


class NativeHandlerPackagingTests(unittest.TestCase):
    def test_native_build_recipes_copy_existing_sources_and_start_without_provider_sdk(self):
        for name in ("Dockerfile.base", "Dockerfile.manifest", "Dockerfile.vast", "Dockerfile.yue2"):
            text = (ROOT / name).read_text()
            with self.subTest(dockerfile=name):
                self.assertNotIn("runpod_worker.py", text)
                self.assertNotIn("handlers_runpod.py", text)
                self.assertNotIn("pip install --no-cache-dir runpod", text)
                self.assertIn('"vast_start.py"', text)
                for line in text.replace("\\\n", " ").splitlines():
                    if not line.startswith("COPY "):
                        continue
                    for source in shlex.split(line)[1:-1]:
                        if source.startswith("--"):
                            continue
                        self.assertTrue(list(ROOT.glob(source)), f"{name}: missing COPY source {source}")

    def test_every_local_module_a_packaged_file_needs_is_packaged(self):
        # Miete 2026-12-26: sonic_engine.py wird nur als Kindprozess gestartet und fehlte im Image.
        import re
        text = (ROOT / "Dockerfile.vast").read_text().replace("\\\n", " ")
        copied = {token for line in text.splitlines() if line.startswith("COPY ") and "*.py" not in line
                  for token in shlex.split(line)[1:-1] if token.endswith(".py")}
        modules = {path.stem for path in ROOT.glob("*.py")}
        for name in sorted(copied):
            source = (ROOT / name).read_text()
            needed = {m for m in modules if re.search(r"^\s*(?:import|from)\s+%s\b|['\"/]%s\.py['\"]" % (m, m), source, re.M)}
            missing = {m + ".py" for m in needed} - copied
            with self.subTest(source=name):
                self.assertFalse(missing, f"{name} needs files missing from Dockerfile.vast: {missing}")

    def test_vast_overlay_copies_native_module_and_all_consumers(self):
        # BASE_IMAGE is immutable; changed Python consumers must not be inherited
        # from an older layer that still imports the deleted provider module.
        sources = set()
        for line in (ROOT / "Dockerfile.vast").read_text().splitlines():
            if not line.startswith("COPY "):
                continue
            tokens = shlex.split(line)
            if tokens and tokens[0] == "COPY":
                sources.update(tokens[1:-1])
        required = {"handlers_native.py", "handlers.py", "handlers_voice.py",
                    "handlers_stems.py", "handlers_ears.py", "handlers_fleet2026.py",
                    "moa_orchestrator.py"}
        self.assertTrue(required <= sources, f"missing overlay sources: {required - sources}")
        for name in required:
            self.assertTrue((ROOT / name).is_file(), name)
            self.assertNotIn("handlers_runpod", (ROOT / name).read_text(), name)


if __name__ == "__main__":
    unittest.main()
