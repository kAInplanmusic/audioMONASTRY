import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[1]


def load(name, relative):
    spec = importlib.util.spec_from_file_location(name, ROOT / relative)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


cleanup = load('production_cleanup_test', 'scripts/production/cleanup-run.py')
bootstrap = load('production_bootstrap_test', 'scripts/production/bootstrap.py')
fleet_teardown = load('fleet_teardown_test', 'scripts/fleet-teardown.py')


class ProductionCleanupTests(unittest.TestCase):
    def test_full_fleet_teardown_recognizes_primary_hedge_and_future_owned_labels(self):
        prefix = 'audiomonastry-vast-'
        for label in ('audiomonastry-vast-brain-43200000000',
                      'audiomonastry-vast-voice-hedge-1',
                      'audiomonastry-vast-future-role-17'):
            self.assertTrue(fleet_teardown.is_owned_vast_label(label, prefix))
        self.assertFalse(fleet_teardown.is_owned_vast_label('other-vast-brain-1', prefix))
        self.assertFalse(fleet_teardown.is_owned_vast_label('', prefix))

    def test_runner_cleanup_deletes_only_exact_run_labels_without_host_state(self):
        own = {'id': 10, 'label': cleanup.vast.PREFIX + 'brain-43200000000'}
        others = [{'id': 11, 'label': cleanup.vast.PREFIX + 'brain-432000000001'},
                  {'id': 12, 'label': 'other-brain-43200000000'}]
        with patch.object(cleanup.vast, 'instances', side_effect=[[own] + others, others]), \
                patch.object(cleanup.vast, 'destroy') as destroy:
            report = cleanup.cleanup('43200000000')
        destroy.assert_called_once_with(10)
        self.assertTrue(report['cleanupPassed'])

    def test_cleanup_attempts_other_deletions_after_one_provider_failure(self):
        rows = [{'id': 10, 'label': cleanup.vast.PREFIX + 'brain-43200000000'},
                {'id': 11, 'label': cleanup.vast.PREFIX + 'ears-43200000000'}]
        with patch.object(cleanup.vast, 'instances', side_effect=[rows, rows[:1]]), \
                patch.object(cleanup.vast, 'destroy', side_effect=[RuntimeError('api unavailable'), None]) as destroy:
            with self.assertRaisesRegex(RuntimeError, 'DELETION_NOT_CONFIRMED'):
                cleanup.cleanup('43200000000')
        self.assertEqual(2, destroy.call_count)

    def test_invalid_run_identifier_cannot_trigger_any_remote_call(self):
        with patch.object(cleanup.vast, 'instances') as instances:
            with self.assertRaisesRegex(RuntimeError, 'Invalid deployment'):
                cleanup.cleanup('43200000000/foreign')
        instances.assert_not_called()

    def test_bootstrap_no_longer_requires_cloudflare_dns_caddy(self):
        source = (Path(bootstrap.__file__)).read_text()
        self.assertNotIn('dns.providers.cloudflare', source)
        self.assertNotIn('snapshot_caddy_override', source)


if __name__ == '__main__':
    unittest.main()
