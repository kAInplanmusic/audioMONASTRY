"""Production deploy environment checks; uses only synthetic legal fixtures."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import unittest.mock

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'production' / 'fleet-env.py'
COMPLETE = {
    'LEGAL_NAME': 'Test Person',
    'LEGAL_STREET': 'Musterweg 5',
    'LEGAL_CITY': '70173 Stuttgart',
    'LEGAL_COUNTRY': 'Deutschland',
    'LEGAL_EMAIL': 'test@example.invalid',
}


class ProductionFleetEnvTests(unittest.TestCase):
    def run_env(self, args, legal=None, app_env_file=None, provider=None, private=None):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        env = os.environ.copy()
        # Keep synthetic test values out of GitHub Actions' log-mask commands;
        # masking is exercised by deployment, not by this hermetic contract test.
        env.pop('GITHUB_ACTIONS', None)
        for key in ('STUDIO_PRIVATE_MODE',) if private is None else ():
            env.pop(key, None)
        if private is not None:
            env['STUDIO_PRIVATE_MODE'] = private
        for key in ('SUPABASE_SECRET', 'SUPABASE_PUBLISHABLE') if provider and not any(k.startswith('SUPABASE') for k in provider) else ():
            env.pop(key, None)
        for key in ('LEGAL_JSON', 'APP_ENV_FILE', 'AUDIO_PROD_PROVIDER_ENV', *COMPLETE.keys(),
                    'LEGAL_PHONE', 'LEGAL_VAT_ID', 'LEGAL_REPRESENT', 'LEGAL_SUPERVISORY'):
            env.pop(key, None)
        env['LEGAL_JSON'] = legal if isinstance(legal, str) else json.dumps(legal or {})
        env['AUDIO_PROD_PROVIDER_ENV'] = json.dumps(provider or {})
        if app_env_file is not None:
            env['APP_ENV_FILE'] = str(app_env_file)
        result = subprocess.run(
            [sys.executable, str(SCRIPT), *args], cwd=temp.name, env=env,
            capture_output=True, text=True, check=False,
        )
        return result, Path(temp.name)

    def run_main(self, secret='', provider=None):
        with unittest.mock.patch.dict(os.environ, {'HETZNER_PRODUCTION_TOKEN': 'h' * 40, 'STUDIO_ACCESS_TOKEN': secret,
                                                   'STUDIO_TOKEN_RECIPIENT': ''}):
            return self.run_env([], COMPLETE, provider=provider)

    def test_private_mode_needs_no_legal_data_and_reaches_the_node(self):
        self.assertEqual(self.run_env(['--require-legal'], private='on')[0].returncode, 0)
        self.assertIn('FLEET_ENV_MISSING:LEGAL_NAME', self.run_env(['--require-legal'], private='off')[0].stderr)
        self.assertIn('FLEET_ENV_INVALID:STUDIO_PRIVATE_MODE', self.run_env(['--require-legal'], private='ja')[0].stderr)
        with unittest.mock.patch.dict(os.environ, {'HETZNER_PRODUCTION_TOKEN': 'h' * 40, 'STUDIO_ACCESS_TOKEN': 'a' * 40}):
            result, folder = self.run_env([], provider={'STUDIO_PRIVATE_MODE': 'off'}, private='on')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('STUDIO_PRIVATE_MODE=on\n', (folder / '.env').read_text())

    def test_broken_legal_secret_never_blocks_private_mode_and_is_never_printed(self):
        broken = 'streng geheimer Text'
        with unittest.mock.patch.dict(os.environ, {'HETZNER_PRODUCTION_TOKEN': 'h' * 40, 'STUDIO_ACCESS_TOKEN': 'a' * 40}):
            self.assertEqual(self.run_env([], broken, private='on')[0].returncode, 0)
            result = self.run_env([], broken, private='off')[0]
        self.assertIn('FLEET_ENV_INVALID:LEGAL_JSON', result.stderr)
        self.assertNotIn('geheimer', result.stdout + result.stderr)

    def test_own_r2_secrets_win_on_new_and_running_nodes(self):
        own = {'CFS3_ACCESS_KEY': 'neu-a', 'CFS3_SECRET_KEY': 'neu-s', 'CFS3_BUCKET': '', 'CFS3_ENDPOINT': ''}
        old = {'CFS3_ACCESS_KEY': 'alt-a', 'CFS3_SECRET_KEY': 'alt-s', 'CFS3_BUCKET': 'b'}
        with unittest.mock.patch.dict(os.environ, {'HETZNER_PRODUCTION_TOKEN': 'h' * 40, 'STUDIO_ACCESS_TOKEN': 'a' * 40, **own}):
            for args, name in (([], '.env'), (['--app-env'], 'app.env')):
                result, folder = self.run_env(args, provider=old, private='on')
                self.assertEqual(result.returncode, 0, result.stderr)
                written = (folder / name).read_text()
                self.assertIn('CFS3_ACCESS_KEY=neu-a\n', written)
                self.assertIn('CFS3_SECRET_KEY=neu-s\n', written)
                self.assertNotIn('alt-', written)
                self.assertNotIn('neu-a', result.stdout + result.stderr)

    def test_r2_endpoint_is_reduced_to_its_host_and_nonsense_is_ignored(self):
        host = 'a' * 32 + '.r2.cloudflarestorage.com'
        old = {'CFS3_ENDPOINT': 'https://alt.example'}
        for given, want in ((f'https://{host}/bucket', f'https://{host}'), (host, f'https://{host}'), ('geheimer-token', 'https://alt.example')):
            with unittest.mock.patch.dict(os.environ, {'HETZNER_PRODUCTION_TOKEN': 'h' * 40, 'STUDIO_ACCESS_TOKEN': 'a' * 40, 'CFS3_ENDPOINT': given}):
                result, folder = self.run_env([], provider=old, private='on')
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn(f'CFS3_ENDPOINT={want}\n', (folder / '.env').read_text())
            self.assertNotIn('geheimer', result.stdout + result.stderr)

    def test_new_supabase_secrets_replace_the_old_keys_under_every_name(self):
        old = {'SUPABASE_URL': 'https://x.supabase.co', 'SUPABASE_SERVICE_ROLE': 'alt-1', 'SB_SERVICE_ROLE': 'alt-1',
               'SUPABASE_ANON_PUB': 'alt-2', 'SB_PUBLISHABLE': 'alt-2'}
        base = {'HETZNER_PRODUCTION_TOKEN': 'h' * 40, 'STUDIO_ACCESS_TOKEN': 'a' * 40}
        new = {'SUPABASE_SECRET': 'sb_secret_' + 'n' * 40, 'SUPABASE_PUBLISHABLE': 'sb_publishable_' + 'p' * 40}
        with unittest.mock.patch.dict(os.environ, {**base, **new}):
            result, folder = self.run_env([], provider=old, private='on')
        self.assertEqual(result.returncode, 0, result.stderr)
        node = (folder / '.env').read_text()
        self.assertNotIn('alt-', node)
        self.assertNotIn('VITE_SB_', node)  # Supabase-Werte gehoeren nicht in den Browser-Build
        for name in ('SUPABASE_SERVICE_ROLE', 'SB_SERVICE_ROLE'):
            self.assertIn(f"{name}={new['SUPABASE_SECRET']}\n", node)
        for name in ('SUPABASE_ANON_PUB', 'SB_PUBLISHABLE'):
            self.assertIn(f"{name}={new['SUPABASE_PUBLISHABLE']}\n", node)
        self.assertNotIn(new['SUPABASE_SECRET'], result.stdout + result.stderr)
        with unittest.mock.patch.dict(os.environ, {**base, 'SUPABASE_SECRET': new['SUPABASE_PUBLISHABLE'], 'SUPABASE_PUBLISHABLE': ''}):
            self.assertIn('FLEET_ENV_INVALID:SUPABASE_SECRET', self.run_env([], provider=old, private='on')[0].stderr)

    def test_secrets_check_names_old_missing_and_refused_keys_without_values(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location('secrets_check', SCRIPT.with_name('secrets-check.py'))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        node = {'SUPABASE_URL': 'https://x.supabase.co', 'SUPABASE_SERVICE_ROLE': 'eyJ-alt', 'SUPABASE_ANON_PUB': 'sb_publishable_geheim'}
        with unittest.mock.patch.object(module, 'status', return_value=401):
            result = module.check(node, {'VAST_API_KEY': 'geheim'}, {}, lambda *_: {'tokenHttpStatus': 403, 'manifests': {}}, get=lambda *_: 200)
        self.assertEqual(result, {'SUPABASE_SECRET': 'ALTER Schluessel', 'SUPABASE_PUBLISHABLE': 'abgelehnt (401)', 'VAST_API_KEY': 'ok',
                                  'HETZNER_PRODUCTION_TOKEN': 'ok', 'GHCR_PASSWORD': 'abgelehnt (403)'})

    def test_worker_env_for_edge_lies_outside_the_repo_and_its_vast_key_reaches_no_node(self):
        with tempfile.TemporaryDirectory() as home:
            target = Path(home) / 'worker.env'
            own = {'HETZNER_PRODUCTION_TOKEN': 'h' * 40, 'STUDIO_ACCESS_TOKEN': 'a' * 40, 'LIFECYCLE_ENV_SOURCE': str(target)}
            with unittest.mock.patch.dict(os.environ, own):
                os.environ.pop('VAST_API_KEY', None)
                self.assertEqual(self.run_env([], provider={}, private='on')[0].returncode, 0)
                self.assertFalse(target.exists())                          # ohne Vast-Schlüssel kein Worker
                os.environ['VAST_API_KEY'] = 'vast-geheim'
                result, folder = self.run_env([], provider={'AI_POD_TOKEN': 'pod-geheim', 'CFS3_BUCKET': 'b'}, private='on')
            self.assertEqual(result.returncode, 0, result.stderr)
            worker = dict(line.split('=', 1) for line in target.read_text().splitlines())
            node = dict(line.split('=', 1) for line in (folder / '.env').read_text().splitlines())
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertEqual((worker['VAST_API_KEY'], worker['AI_POD_TOKEN'], worker['CFS3_BUCKET']), ('vast-geheim', 'pod-geheim', 'b'))
            self.assertEqual(worker['VAST_APP_TOKEN'], node['STUDIO_ACCESS_TOKEN'])
            self.assertEqual((node['AI_FLEET_MODE'], node['AI_MODE'], 'AI_POD_TOKEN' in node), ('pods', 'off', False))  # Karten erst per Startknopf
            self.assertEqual(worker['AI_FLEET_WORKER_SECRET'], node['AI_FLEET_WORKER_SECRET'])  # beide Seiten müssen passen
            self.assertGreaterEqual(len(worker['AI_FLEET_WORKER_SECRET']), 32)
            for text in ((folder / '.env').read_text(), (folder / '.env.deploy').read_text(), result.stdout + result.stderr):
                self.assertNotIn('vast-geheim', text)

    def test_own_studio_token_secret_wins_and_is_never_printed(self):
        token = 'neu-' + 'a' * 40
        result, folder = self.run_main(token, {'STUDIO_ACCESS_TOKEN': 'alt-' + 'b' * 40})
        self.assertEqual(result.returncode, 0, result.stderr)
        for name in ('.env', '.env.deploy'):
            self.assertIn(f'STUDIO_ACCESS_TOKEN={token}\n', (folder / name).read_text())
        self.assertNotIn(token, result.stdout + result.stderr)

    def test_deploy_prefers_own_secrets_over_the_provider_block(self):
        source = (SCRIPT.parent / 'deploy.py').read_text()
        namespace = {'os': os}
        exec(source[source.index('def apply_own_secrets'):source.index('def main()')], namespace)
        provider = {'VAST_API_KEY': 'alt', 'STUDIO_ACCESS_TOKEN': 'alt', 'CFS3_BUCKET': 'b'}
        namespace['apply_own_secrets'](provider, {'VAST_API_KEY': ' neu\n', 'STUDIO_ACCESS_TOKEN': ''})
        self.assertEqual(provider, {'VAST_API_KEY': 'neu', 'STUDIO_ACCESS_TOKEN': 'alt', 'CFS3_BUCKET': 'b'})

    def test_missing_short_or_unsafe_studio_token_stops_before_any_server(self):
        self.assertIn('FLEET_ENV_MISSING:STUDIO_ACCESS_TOKEN', self.run_main()[0].stderr)
        for bad in ('zu-kurz', 'x' * 40 + ' leer', 'x' * 40 + '$HOME'):
            result, folder = self.run_main(bad)
            self.assertIn('FLEET_ENV_INVALID:STUDIO_ACCESS_TOKEN', result.stderr)
            self.assertNotIn(bad, result.stderr)
            self.assertFalse((folder / '.env').exists())

    def test_require_legal_accepts_complete_required_fields_without_printing_values(self):
        result, _ = self.run_env(['--require-legal'], COMPLETE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('LEGAL_NAME', result.stdout)
        self.assertNotIn('Test Person', result.stdout)
        self.assertNotIn('test@example.invalid', result.stdout)

    def test_existing_provider_environment_supplies_legal_fields_without_echoing_values(self):
        result, _ = self.run_env(['--require-legal'], provider=COMPLETE)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('LEGAL_EMAIL', result.stdout)
        self.assertNotIn('Test Person', result.stdout)
        self.assertNotIn('test@example.invalid', result.stdout)

    def test_require_legal_fails_closed_with_missing_required_field_names(self):
        partial = {key: value for key, value in COMPLETE.items() if key != 'LEGAL_STREET'}
        result, _ = self.run_env(['--require-legal'], partial)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('FLEET_ENV_MISSING:LEGAL_STREET', result.stderr)
        self.assertNotIn('Test Person', result.stderr)

    def test_require_legal_rejects_placeholders_and_broken_mail_by_name_only(self):
        for key, value in (('LEGAL_STREET', '…'), ('LEGAL_NAME', 'TODO(operator): Name'), ('LEGAL_EMAIL', 'kein-at')):
            result, _ = self.run_env(['--require-legal'], {**COMPLETE, key: value})
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('FLEET_ENV_INVALID:' + key, result.stderr)
            self.assertNotIn(value, result.stderr)

    def test_optional_legal_fields_survive_the_json_path(self):
        extra = {**COMPLETE, 'LEGAL_REPRESENT': 'Andere Person', 'LEGAL_SUPERVISORY': 'Behoerde'}
        result, workdir = self.run_env(['--app-env', '--require-legal'], extra)
        self.assertEqual(result.returncode, 0, result.stderr)
        written = (workdir / 'app.env').read_text(encoding='utf-8')
        self.assertIn('LEGAL_REPRESENT=Andere Person', written)
        self.assertIn('LEGAL_SUPERVISORY=Behoerde', written)

    def test_app_legal_mode_merges_encrypted_env_values_before_validation(self):
        with tempfile.TemporaryDirectory() as root:
            env_file = Path(root) / 'sealed.env'
            env_file.write_text('LEGAL_NAME=Test Person\nLEGAL_STREET=Musterweg 5\n', encoding='utf-8')
            rest = {key: value for key, value in COMPLETE.items() if key not in {'LEGAL_NAME', 'LEGAL_STREET'}}
            result, workdir = self.run_env(['--app-env', '--require-legal'], rest, env_file)
            self.assertEqual(result.returncode, 0, result.stderr)
            output = workdir / 'app.env'
            self.assertTrue(output.is_file())
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
            self.assertIn('LEGAL_NAME=Test Person', output.read_text(encoding='utf-8'))
            self.assertNotIn('Test Person', result.stdout)

    def test_app_legal_uses_existing_node_values_as_fallback(self):
        with tempfile.TemporaryDirectory() as root:
            env_file = Path(root) / 'existing-legal.env'
            env_file.write_text(''.join(f'{key}={value}\n' for key, value in COMPLETE.items()), encoding='utf-8')
            result, workdir = self.run_env(['--app-env', '--require-legal'], app_env_file=env_file)
            self.assertEqual(result.returncode, 0, result.stderr)
            written = (workdir / 'app.env').read_text(encoding='utf-8')
            self.assertIn('LEGAL_STREET=Musterweg 5', written)
            self.assertNotIn('Test Person', result.stdout)

    def test_explicit_legal_json_overrides_existing_node_values(self):
        with tempfile.TemporaryDirectory() as root:
            env_file = Path(root) / 'existing-legal.env'
            env_file.write_text(''.join(f'{key}={value}\n' for key, value in COMPLETE.items()), encoding='utf-8')
            result, workdir = self.run_env(
                ['--app-env', '--require-legal'], {'LEGAL_CITY': '70174 Stuttgart'}, env_file,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            written = (workdir / 'app.env').read_text(encoding='utf-8')
            self.assertIn('LEGAL_CITY=70174 Stuttgart', written)
            self.assertNotIn('70173 Stuttgart', written)

    def test_legal_only_requires_complete_fields(self):
        result, _ = self.run_env(['--legal-only'], {'LEGAL_NAME': COMPLETE['LEGAL_NAME']})
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('FLEET_ENV_MISSING:LEGAL_STREET,LEGAL_CITY,LEGAL_COUNTRY,LEGAL_EMAIL', result.stderr)


if __name__ == '__main__':
    unittest.main()
