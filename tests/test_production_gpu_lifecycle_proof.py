"""Ablauf des GPU-Nachweises gegen eine nachgestellte Flotte: loescht immer, bricht im Trockenlauf vor jeder Miete ab."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import re
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('gpu_proof', ROOT / 'scripts/production/gpu-lifecycle-proof.py')
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
ROLES = ['brain', 'ears', 'voice', 'music', 'studio', 'audio-brain', 'song', 'vis']


class World:
    """Zeitgesteuerte Flotte: Miete 6 min, Pause nach 5 min, Ersatz nach 9 min."""

    def __init__(self, armed=True, rent_fails=False, restarts=False, swaps=False):
        self.now, self.armed, self.rent_fails, self.restarts, self.swaps = 0.0, armed, rent_fails, restarts, swaps
        self.rented = self.broken = self.woken = None
        self.on = False
        self.ran = []

    def clock(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds

    def replaced(self):
        return self.broken is not None and self.now - self.broken > 540

    def paused(self):
        return self.on and self.woken is None and self.now - self.on_at > 300

    def run(self, ip, script, stdin=None, timeout=300):
        self.ran.append(script)
        if script == p.SNAPSHOT:
            up = self.rented is not None and self.now - self.rented > 360 and not self.rent_fails
            inst = {r: {'id': 100 + i, 'readyAt': 5, 'rentedAt': 1} for i, r in enumerate(ROLES)} if up else {}
            if self.broken is not None:
                inst['ears'] = {'id': 999, 'readyAt': self.broken + 540, 'rentedAt': self.broken + 200} if self.replaced() else inst['ears']
            if self.swaps and self.woken:
                inst['vis'] = {**inst['vis'], 'id': 777}
            paused = ['voice'] if self.paused() else []
            return 0, json.dumps({'promoted': up, 'failedRoles': {}, 'instances': inst, 'ready': sorted(inst), 'stopped': paused, 'paused': paused, 'lost': [],
                                  'resumed': ['voice'] if self.woken else [], 'rent': 'exited' if up else 'failed' if self.rent_fails else 'running',
                                  'rentResult': 'exit-code' if self.rent_fails else 'success', 'service': 'active'})
        if 'worker.py --apply' in script:
            return 0, '1\n' if self.armed else '0\n'
        if 'docker inspect' in script:
            return 0, f'start{self.restarts and self.broken} 0\n'
        if script == p.RENT_START:
            self.rented = self.now
        if script == p.DESTROY:
            self.broken = self.now
        return 0, 'AI_POD_TOKEN=geheim-pod\n' if 'AI_POD_TOKEN=' in script and stdin is None else 'ok\n'

    def fetch(self, path, token, payload=None, timeout=60):
        if path == '/api/ai/mode':
            if not self.on:
                self.on, self.on_at = True, self.now
            return 200, 'application/json', b'{"mode": "on-no-visuals"}'
        if path == '/api/ai/fleet/status':
            prints = {r: 'neu' if r == 'ears' and self.replaced() else 'alt' for r in ROLES}
            return 200, '', json.dumps({'podEndpoints': prints, 'podHealth': {'roles': {'ears': {'inRotation': self.broken is None or self.replaced()}}}}).encode()
        if path == '/api/voice/tts':
            if self.paused():
                self.now += 100
                self.woken = self.now
            return 200, 'audio/wav', b'x' * 30_000
        return 200, 'application/json', b'{"provider": "pod"}'


def prove(world):
    proof = p.Proof({'app': 'a', 'edge': 'e'}, 'studio-geheim', run=world.run, fetch=world.fetch, sleep=world.sleep, clock=world.clock)
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        code = proof.main()
    return code, proof.report, out.getvalue()


class ProofTests(unittest.TestCase):
    def test_full_run_proves_every_step_and_deletes_the_gpus(self):
        world = World()
        code, report, out = prove(world)
        self.assertEqual(code, 0, report)
        self.assertEqual(set(report), {'miete', 'pause', 'wecken', 'ausfall', 'ruhe', 'neustart', 'geloescht'})
        self.assertEqual((report['wecken']['ersterAuftrag'], report['wecken']['weg']), (True, 'geweckt'))
        self.assertEqual(world.ran[-1], p.CLEANUP)
        self.assertNotIn('geheim', out)
        self.assertLess(world.now, p.MAX_MINUTES * 60)

    def test_dry_run_worker_stops_before_any_rental(self):
        world = World(armed=False)
        code, report, _ = prove(world)
        self.assertEqual(code, 1)
        self.assertIn('Trockenlauf', report['abbruch']['grund'])
        self.assertNotIn(p.RENT_START, world.ran)

    def test_failed_rental_and_app_restart_are_red_but_still_cleaned_up(self):
        for world, key in ((World(rent_fails=True), 'abbruch'), (World(restarts=True), 'neustart'), (World(swaps=True), 'ruhe')):
            code, report, _ = prove(world)
            self.assertEqual((code, report[key]['ok'], world.ran[-1]), (1, False, p.CLEANUP))

    def test_button_run_starts_uses_and_switches_off(self):
        class Button(World):
            pressed = None

            def sleep(self, seconds):
                super().sleep(seconds)
                time.sleep(0.005)          # der Song laeuft in einem echten Thread neben der nachgestellten Uhr

            def run(self, ip, script, stdin=None, timeout=300):
                return (0, '0\n') if script == p.COUNT else super().run(ip, script, stdin, timeout)

            def fetch(self, path, token, payload=None, timeout=60):
                if path == '/api/ai/fleet/power':
                    if payload:
                        self.pressed, self.rented = payload['action'], self.now
                    up = self.pressed == 'start'
                    phase = ('failed' if self.rent_fails else 'running' if self.now - self.rented > 400 else 'starting') if up else 'off'
                    return 200, '', json.dumps({'phase': phase, 'ready': 8, 'total': 8, 'message': 'kein Angebot'}).encode()
                if (payload or {}).get('task') == 'song':
                    return 200, '', json.dumps({'output': [{'audioBase64': 'QUFB' * 500_000}]}).encode()
                if path == '/api/ai/mode':
                    return 200, '', json.dumps({'mode': 'on-no-visuals' if self.pressed == 'start' else 'pseudo-gpu'}).encode()
                return super().fetch(path, token, payload, timeout)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(setattr, p, 'SONG_FILE', p.SONG_FILE)
        p.SONG_FILE = Path(folder.name) / 'song.wav'
        for world, expected in ((Button(), 0), (Button(rent_fails=True), 1)):
            proof = p.ButtonProof({'app': 'a', 'edge': 'e'}, 'studio-geheim', run=world.run, fetch=world.fetch, sleep=world.sleep, clock=world.clock)
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual((proof.main(), world.ran[-1]), (expected, p.CLEANUP), proof.report)
        self.assertEqual(p.SONG_FILE.stat().st_size, 1_500_000)
        self.assertIn('kein Angebot', proof.report['abbruch']['grund'])

    def test_remote_scripts_are_valid_shell_and_python(self):
        for script in (p.RENT_START, p.SNAPSHOT, p.DESTROY, p.CLEANUP, p.COUNT, p.COMPOSE):
            run = subprocess.run(['bash', '-n'], input='main() {\n' + script + '\n}\n', capture_output=True, text=True)
            self.assertEqual((run.returncode, run.stderr), (0, ''))
            for body in re.findall(r"<<'PY'\n(.*?)\nPY\n", script, re.S):
                compile(body, 'remote', 'exec')

    def test_workflow_always_deletes_the_gpus(self):
        text = (ROOT / '.github/workflows/production-deploy.yml').read_text()
        self.assertRegex(text, r"if: always\(\) && inputs\.mode == 'gpu-proof'\n\s+timeout-minutes: 12\n\s+run: python3 -u scripts/production/gpu-lifecycle-proof\.py --cleanup")


if __name__ == '__main__':
    unittest.main()
