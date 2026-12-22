"""Rückweg nach app-update/deploy: Vorgänger-Image wird gesichert, getauscht und richtig gestempelt."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('scope', ROOT / 'scripts/production/app-update-scope.py')
scope = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scope)

# Docker-Attrappe: jedes Tag ist eine Datei, ihr Inhalt der Commit im Image.
FAKE_DOCKER = r'''#!/usr/bin/env bash
f() { echo "$STATE/$(echo "$1" | tr ':' '_')"; }
case "$1 $2" in
  "image tag") cp "$(f "$3")" "$(f "$4")" ;;
  "image rm") rm "$(f "$3")" ;;
  "image inspect") if [ "$3" = --format ]; then echo "AUDIOMONASTRY_COMMIT=$(cat "$(f "$5")")"; else test -f "$(f "$3")"; fi ;;
  "compose "*) echo "$*" >> "$STATE/compose.log" ;;
  *) exit 9 ;;
esac
'''


class RollbackScript(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        (self.dir / 'bin').mkdir()
        (self.dir / 'state').mkdir()
        docker = self.dir / 'bin/docker'
        docker.write_text(FAKE_DOCKER)
        docker.chmod(0o755)
        self.env_file = self.dir / '.env'
        self.env_file.write_text('SECRET=bleibt\nAUDIOMONASTRY_COMMIT=neu\n')
        (self.dir / 'state/audiomonastry_hetzner').write_text('neu')

    def run_script(self):
        return subprocess.run(['bash', str(ROOT / 'scripts/hetzner/app-rollback.sh')], capture_output=True, text=True,
                              env={**os.environ, 'PATH': f"{self.dir / 'bin'}:{os.environ['PATH']}",
                                   'STATE': str(self.dir / 'state'), 'APP_DIR': str(self.dir)})

    def test_swaps_there_and_back(self):
        (self.dir / 'state/audiomonastry_hetzner-rollback').write_text('alt')
        for expected in ('alt', 'neu'):
            result = self.run_script()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), 'ROLLBACK_COMMIT=' + expected)
            self.assertEqual(self.env_file.read_text(), f'SECRET=bleibt\nAUDIOMONASTRY_COMMIT={expected}\n')
        self.assertIn('--no-build', (self.dir / 'state/compose.log').read_text())

    def test_without_backup_nothing_changes(self):
        before = self.env_file.read_text()
        self.assertEqual(self.run_script().returncode, 1)
        self.assertEqual(self.env_file.read_text(), before)
        self.assertFalse((self.dir / 'state/compose.log').exists())


class BackupBeforeBuild(unittest.TestCase):
    def test_both_deploy_paths_save_the_previous_image_first(self):
        workflow = (ROOT / '.github/workflows/production-deploy.yml').read_text()
        self.assertLess(workflow.index('tag audiomonastry:hetzner audiomonastry:hetzner-rollback'),
                        workflow.index('docker build -q -t audiomonastry:hetzner'))
        bootstrap = (ROOT / 'scripts/production/bootstrap.py').read_text()
        self.assertLess(bootstrap.index("'audiomonastry:hetzner-rollback'"), bootstrap.index("compose+['build'"))


class UpdateScope(unittest.TestCase):
    @staticmethod
    def lock(**packages):
        return {'packages': {'': {'version': '1'}, **{'node_modules/' + k: v for k, v in packages.items()}}}

    def test_frontend_and_dev_packages_are_fine(self):
        old = self.lock(express={'version': '5'}, parse5={'version': '8.1.0', 'dev': True})
        new = self.lock(express={'version': '5'}, parse5={'version': '8.1.1', 'dev': True})
        self.assertEqual(scope.reasons(['src/App.tsx', 'server/realtime.ts'], old, new), [])

    def test_runtime_package_and_services_need_a_full_deploy(self):
        old, new = self.lock(express={'version': '5'}), self.lock(express={'version': '6'})
        self.assertEqual(scope.reasons(['services/master-player/app.py'], old, new),
                         ['services/master-player/app.py', 'npm: express'])

    def test_unknown_live_commit_is_refused(self):
        self.assertEqual(scope.main('unknown'), 1)


if __name__ == '__main__':
    unittest.main()
