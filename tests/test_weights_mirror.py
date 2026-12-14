"""Gewichte-Spiegel ↔ Pod-Start, durchgehend ohne Netz.

Ein gefälschter Hugging-Face-Download erzeugt ein echtes HF-Cache-Layout (blobs +
Snapshot-Symlink). Der Spiegel packt es, legt Archiv + SHA-256 in einen Speicher-Stub;
pod_start.py lädt es per file://-URL, prüft den Hash und entpackt – der Snapshot-Link
zeigt danach auf die Datei.

Lauf: python3 tests/test_weights_mirror.py
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import os
import pathlib
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))
sys.path.insert(0, str(ROOT / "services" / "audiomonastry-ai-runtime"))


def _load(name: str, path: pathlib.Path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader
    spec.loader.exec_module(mod)
    return mod


mirror = _load("weights_mirror", ROOT / "scripts" / "weights-mirror.py")
import pod_start  # noqa: E402


class Store:
    def __init__(self, present=()):
        self.objects = {k: b"x" for k in present}
        self.files = {}

    def head(self, key):
        return {"content-length": str(len(self.objects[key]))} if key in self.objects else None

    def put_file(self, key, path, content_type, meta=None):
        with open(path, "rb") as fh:
            self.objects[key] = fh.read()
        self.files[key] = meta

    def put_bytes(self, key, data, content_type="", meta=None):
        self.objects[key] = data

    def get_bytes(self, key):
        return self.objects.get(key)

    def presign(self, method, key, ttl):
        return f"https://r2.invalid/{key}"


def fake_download(repo, revision, cache_dir, token, **kwargs):
    base = os.path.join(cache_dir, "models--" + repo.replace("/", "--"))
    os.makedirs(os.path.join(base, "blobs"), exist_ok=True)
    rev = revision or "0" * 40
    snap = os.path.join(base, "snapshots", rev)
    os.makedirs(snap, exist_ok=True)
    with open(os.path.join(base, "blobs", "b1"), "wb") as fh:
        fh.write(f"weights of {repo}".encode())
    os.symlink(os.path.join("..", "..", "blobs", "b1"), os.path.join(snap, "model.safetensors"))
    return snap


class MirrorTest(unittest.TestCase):
    def setUp(self):
        mirror.download = fake_download

    def run_main(self, store, *argv):
        mirror.s3lite.S3Target.from_r2_env = staticmethod(lambda env=None: store)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = mirror.main(list(argv))
        return code, out.getvalue()

    def models(self):
        return mirror._pods_module().load_models()

    def tar_keys(self, mid):
        rev = self.models()[mid]["revision"]
        key = mirror._pods_module().weight_key("weights", mid, rev)
        return [key, key[:-4] + ".sha256"]

    def test_ohne_yes_nur_auflisten(self):
        store = Store()
        code, out = self.run_main(store, "--only", "studio")
        self.assertEqual(code, 3)
        self.assertEqual(store.objects, {})
        self.assertIn("weights/bs-roformer-sw-6stem/", out)
        # directRepo-Modelle laedt der Pod direkt; der Spiegel ignoriert sie wie weight_entries.
        for mid in ("sonicmaster", "mvsep-mega-53", "mel-roformer-bve", "mel-roformer-dereverb"):
            self.assertTrue(self.models()[mid].get("directRepo"))
            self.assertNotIn(f"weights/{mid}/", out)

    def test_nur_manifestmodelle_und_flottenrollen(self):
        pods = mirror._pods_module()
        fleet, models = pods.load_fleet(), self.models()
        for pod in fleet["pods"]:
            for mid in pod["models"]:
                self.assertIn(mid, models)
        for mid in list(mirror.EXTRA_REPOS) + list(mirror.EXTRA_MANIFEST_REPOS):
            self.assertIn(mid, models, f"Spiegel-Sonderfall fuer entferntes Modell {mid}")

    def test_vorhandene_werden_uebersprungen(self):
        code, out = self.run_main(Store(present=self.tar_keys("bs-roformer-sw-6stem")), "--only", "studio", "--yes")
        self.assertEqual(code, 0)
        self.assertIn("Alles gespiegelt", out)

    def test_tar_ohne_sha256_gilt_als_fehlend(self):
        code, out = self.run_main(Store(present=self.tar_keys("bs-roformer-sw-6stem")[:1]), "--only", "studio")
        self.assertEqual(code, 3, out)

    def test_dateiweises_manifest_gilt_als_vorhanden(self):
        import json
        m = self.models()["bs-roformer-sw-6stem"]
        key = mirror._pods_module().manifest_key("weights", "bs-roformer-sw-6stem", m["revision"])
        files = [{"path": f["path"], "size": f["size"], "sha256": "a" * 64} for f in m.get("requiredWeightFiles") or []]
        files = files or [{"path": "model.safetensors", "size": 1, "sha256": "a" * 64}]
        store = Store()
        store.objects[key] = json.dumps({"repo": m["repository"], "revision": m["revision"], "files": files}).encode()
        code, out = self.run_main(store, "--only", "studio")
        self.assertEqual(code, 0, out)
        self.assertIn("Alles gespiegelt", out)
        # Ungueltiges Manifest (falsche Revision) zaehlt nicht.
        store.objects[key] = json.dumps({"repo": m["repository"], "revision": "0" * 40, "files": files}).encode()
        code, _ = self.run_main(store, "--only", "studio")
        self.assertEqual(code, 3)

    def test_spiegel_und_pod_start_passen_zusammen(self):
        store = Store()
        mid = "bs-roformer-sw-6stem"
        m = self.models()[mid]
        with tempfile.TemporaryDirectory() as tmp:
            code, out = self.run_main(store, "--only", "studio", "--yes", "--workdir", tmp)
            self.assertEqual(code, 0, out)
            tar_key = next(k for k in store.objects if k.endswith(".tar") and f"/{mid}/" in k)
            sha = store.objects[tar_key[:-4] + ".sha256"].decode().split()[0]
            self.assertEqual(store.files[tar_key]["sha256"], sha)
            src = os.path.join(tmp, "dl.tar")
            with open(src, "wb") as fh:
                fh.write(store.objects[tar_key])
            entry = {"name": "m.tar", "url": pathlib.Path(src).as_uri(), "sha256": sha}
            hf = os.path.join(tmp, "hf")
            pod_start.fetch_weights([entry], hf, os.path.join(tmp, "w"), parallel=1)
            repo = m["repository"]
            link = os.path.join(hf, "hub", "models--" + repo.replace("/", "--"), "snapshots", m["revision"], "model.safetensors")
            with open(link, "rb") as fh:
                self.assertEqual(fh.read(), f"weights of {repo}".encode())

    def test_acestep_xl_bringt_vae_und_text_encoder_gepinnt_mit(self):
        # FLEET-P1-010: VAE + Text-Encoder aus acestep-v15-shared (Repo/Revision aus dem
        # Manifest), nur die zwei Unterordner – im selben Archiv wie das XL-Modell.
        seen = []

        def dl(repo, rev, cache, tok, allow_patterns=None, **kwargs):
            seen.append((repo, rev, allow_patterns))
            return fake_download(repo, rev, cache, tok)

        mirror.download = dl
        models = self.models()
        shared = models["acestep-v15-shared"]
        for mid in ("acestep-v15-xl-base", "acestep-v15-xl-turbo"):
            seen.clear()
            with tempfile.TemporaryDirectory() as tmp:
                mirror.build_archive(mid, models[mid], tmp, None, models)
            self.assertEqual(seen, [(models[mid]["repository"], models[mid]["revision"], None),
                                    (shared["repository"], shared["revision"], ["vae/*", "Qwen3-Embedding-0.6B/*"])])

    def test_ungepinnter_baustein_bricht_ab(self):
        models = mirror._pods_module().load_models()
        broken = dict(models, **{"acestep-v15-shared": dict(models["acestep-v15-shared"], revision="main")})
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(ValueError):
            mirror.build_archive("acestep-v15-xl-base", models["acestep-v15-xl-base"], tmp, None, broken)


if __name__ == "__main__":
    unittest.main(verbosity=2)
