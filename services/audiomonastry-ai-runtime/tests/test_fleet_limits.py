"""Manifest-gebundene Grenzen der Vast-Flotte (2026-12-14).

    python3 -m unittest services/audiomonastry-ai-runtime/tests/test_fleet_limits.py

* brain: Token-Budget = maxModelLen (Manifest) minus angeforderte Ausgabe-Token;
  aeltester Verlauf faellt zuerst weg, Systemprompt nie.
* sonicmaster: Manifest maxDuration/timeout passen zum Handler.
* Runtime: nur Manifest-IDs sind ausfuehrbar (fail closed).
"""
from __future__ import annotations

import pathlib
import sys
import unittest
from unittest import mock

RUNTIME_DIR = pathlib.Path(__file__).resolve().parent.parent
if str(RUNTIME_DIR) not in sys.path:
    sys.path.insert(0, str(RUNTIME_DIR))

import handlers  # noqa: E402
import handlers_fleet2026 as hf  # noqa: E402
import registry  # noqa: E402
from model_manager import ModelDefinition, ModelUnavailableError  # noqa: E402

MODELS = {m["id"]: m for m in registry.read_manifest()["models"]}


def words(messages):
    """Testzaehler: ein Token je Wort (deterministisch)."""
    return sum(len(m["content"].split()) for m in messages)


class BrainBudgetTest(unittest.TestCase):
    def test_kontextfenster_kommt_aus_dem_manifest(self):
        self.assertEqual(hf.brain_max_model_len("qwen38-27b-fp8"), MODELS["qwen38-27b-fp8"]["maxModelLen"])
        self.assertEqual(MODELS["qwen38-27b-fp8"]["maxModelLen"], 8192)
        source = (RUNTIME_DIR / "handlers_fleet2026.py").read_text(encoding="utf-8")
        self.assertIn("max_model_len=max_model_len", source)
        self.assertNotIn("8192", source)

    def test_aeltester_verlauf_faellt_zuerst_system_nie(self):
        history = [{"role": "user", "content": "alt " * 5}, {"role": "assistant", "content": "mittel " * 5},
                   {"role": "user", "content": "neu " * 5}]
        messages, dropped, used = hf.fit_brain_messages("sys " * 3, history, "frage " * 2, words, 12)
        self.assertEqual(dropped, 2)
        self.assertEqual(messages[0], {"role": "system", "content": "sys " * 3})
        self.assertEqual(messages[1]["content"], "neu " * 5)
        self.assertEqual(messages[-1]["content"], "frage " * 2)
        self.assertLessEqual(used, 12)

    def test_zu_lang_auch_ohne_verlauf_gibt_deutschen_fehler(self):
        with self.assertRaisesRegex(ModelUnavailableError, "Anfrage zu lang"):
            hf.fit_brain_messages("sys " * 10, [{"role": "user", "content": "x"}], "frage " * 10, words, 15)

    def test_budget_beruecksichtigt_ausgabe_token(self):
        fake_tok = mock.Mock()
        def template(msgs, tokenize=False, **_):
            text = " ".join(m["content"] for m in msgs)
            return text.split() if tokenize else text
        fake_tok.apply_chat_template.side_effect = template
        engine = mock.Mock()
        engine.get_tokenizer.return_value = fake_tok
        engine.generate.return_value = [mock.Mock(outputs=[mock.Mock(text="ok")])]
        vllm = mock.Mock()
        definition = ModelDefinition.from_dict(dict(MODELS["qwen38-27b-fp8"]))
        prompt = "wort " * 7000
        with mock.patch.object(hf, "_require", return_value=vllm), \
                mock.patch.object(hf, "_cached", return_value=engine):
            # 7000 Token + 2048 Ausgabe > 8192 -> klare Ablehnung, kein vLLM-Aufruf.
            with self.assertRaisesRegex(ModelUnavailableError, "Anfrage zu lang"):
                hf.brain_infer("qwen38-27b-fp8", definition, {"prompt": prompt, "maxTokens": 2048})
            engine.generate.assert_not_called()
            out = hf.brain_infer("qwen38-27b-fp8", definition, {
                "prompt": prompt, "maxTokens": 512, "system": "regel",
                "history": [{"role": "user", "content": "alt " * 1000}]})
        self.assertEqual(out["historyDropped"], 1)
        self.assertEqual(vllm.SamplingParams.call_args.kwargs["max_tokens"], 512)


class SonicMasterLimitTest(unittest.TestCase):
    def test_manifest_entspricht_handler(self):
        entry = MODELS["sonicmaster"]
        self.assertEqual(entry["maxDuration"], 240)
        self.assertGreater(entry["timeout"], hf.SONICMASTER_INFERENCE_DEADLINE_SECONDS)


class YuE2LimitTest(unittest.TestCase):
    def test_tokenrate_und_obergrenze_im_manifest(self):
        entry = MODELS["yue2-3b"]
        self.assertEqual(entry["semanticTokensPerSecond"], 50)
        self.assertEqual(entry["maxSemanticTokens"], 9000)


class ManifestGateTest(unittest.TestCase):
    LEGACY = ("whisper-large-v3", "htdemucs-6s", "bark-small", "xtts-v2", "stable-audio-open-1.0",
              "musicgen-small", "pyannote-diarization", "qwen2-audio-7b", "acestep-v15-xl-sft")

    def test_nicht_manifest_ids_fail_closed(self):
        for model_id in self.LEGACY:
            self.assertNotIn(model_id, MODELS)
            definition = ModelDefinition.from_dict({"id": model_id, "repository": "x/y", "revision": "r", "task": "song"})
            for task in ("song", "tts", "sing", "transcribe", "understand", "stem.separate", "analyze"):
                with self.assertRaisesRegex(ModelUnavailableError, "not in manifest"):
                    handlers.run_inference(task, model_id, definition, {})

    def test_manifest_ids_erreichen_den_handler(self):
        definition = ModelDefinition.from_dict(dict(MODELS["sonicmaster"]))
        with mock.patch.dict(handlers.HANDLERS, {"master": lambda *_: {"ok": True}}):
            self.assertEqual(handlers.run_inference("audio.master", "sonicmaster", definition, {}), {"ok": True})

    def test_ungenutzte_tasks_sind_entfernt(self):
        manifest_tasks = {handlers._normalize_task(m["task"]) for m in MODELS.values()}
        for task in ("classify", "transcribe", "diarize", "image.embed", "agent.orchestrate"):
            self.assertNotIn(task, manifest_tasks)
            self.assertNotIn(task, handlers.HANDLERS)


if __name__ == "__main__":
    unittest.main(verbosity=2)
