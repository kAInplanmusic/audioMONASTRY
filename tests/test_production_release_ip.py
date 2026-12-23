import importlib.util
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/production/release-floating-ip.py'
spec = importlib.util.spec_from_file_location('release_floating_ip', SCRIPT)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

IP = '192.0.2.1'


def fip(**kw):
    return {'id': 7, 'ip': IP, 'name': 'audiomonastry-floating', 'server': None, 'labels': {}, 'protection': {'delete': False}, **kw}


class ReleaseIp(unittest.TestCase):
    def test_nur_die_genannte_adresse_wird_geloescht(self):
        other = fip(id=8, ip='192.0.2.2')
        calls = []

        def call(method, path):
            calls.append((method, path))
            return {'floating_ips': [other] if ('DELETE', '/floating_ips/7') in calls else [fip(), other]}
        with mock.patch.object(mod, 'call', call):
            self.assertEqual(mod.main([IP]), 0)
        self.assertEqual([c for c in calls if c[0] == 'DELETE'], [('DELETE', '/floating_ips/7')])

    def test_zugeordnet_geschuetzt_fremd_oder_unbekannt_bleibt(self):
        for items in ([fip(server=3)], [fip(protection={'delete': True})], [fip(name='anderes')], []):
            with self.assertRaises(SystemExit):
                mod.choose(items, IP)

    def test_ungueltige_eingabe_fragt_hetzner_nicht(self):
        with mock.patch.object(mod, 'call') as call:
            for arg in ('app', '', 'alle'):
                with self.assertRaises(ValueError):
                    mod.main([arg])
            call.assert_not_called()


if __name__ == '__main__':
    unittest.main()
