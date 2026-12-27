import importlib.util
from pathlib import Path
import unittest
import unittest.mock

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('dns_wire', ROOT/'scripts/production/wire-dns.py')
dns = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dns)


class ProductionDnsTests(unittest.TestCase):
    def setUp(self):
        self.nodes = [{'name':'audiomonastry-'+role+'-1','status':'running',
            'labels':{'app':'audiomonastry','role':role},'public_net':{'ipv4':{'ip':'1.1.1.1'}}}
            for role in ('app','sfu','media')]

    def test_plan_is_idempotent_and_only_touches_production_hosts(self):
        initial = dns.plan(self.nodes,[])
        records = [{'name':item['name'],'type':'A','ttl':item['after']['ttl'],
                    'records':[{'value':v} for v in item['after']['values']]} for item in initial]
        records.append({'name':'unrelated','type':'A','ttl':60,'records':[{'value':'8.8.8.8'}]})
        self.assertTrue(all(row['changed'] for row in initial))
        self.assertFalse(any(row['changed'] for row in dns.plan(self.nodes,records)))
        self.assertEqual(set(dns.HOSTS), {row['name'] for row in initial})

    def test_www_gets_a_certificate_and_redirects_on_every_app_caddyfile(self):
        # fleet-up installiert das Repo-Caddyfile (DEPLOY_INSTALL_CADDYFILE=1), mode=deploy den ersten Teil von dns01.
        root = Path(__file__).resolve().parents[1]
        self.assertIn("'DEPLOY_INSTALL_CADDYFILE': '1'", (root / 'scripts/production/fleet-env.py').read_text())
        self.assertIn("'WWW_DOMAIN': f'www.{DOMAIN}'", (root / 'scripts/production/fleet-env.py').read_text())
        self.assertIn('WWW_DOMAIN: ${WWW_DOMAIN:-http://www.invalid}', (root / 'docker-compose.hetzner.yml').read_text())
        dns01 = (root / 'scripts/hetzner/Caddyfile.dns01').read_text().split('# SFU-TKnoten:')[0]
        for text in ((root / 'Caddyfile').read_text(), dns01):
            for name in ('WWW_DOMAIN:http://www.invalid', 'WWW_DOMAIN'):
                text = text.replace('{$' + name + '}', 'www.audiomonastry.de')
            text = text.replace('{$DOMAIN:audiomonastry.de}', 'audiomonastry.de').replace('{$DOMAIN}', 'audiomonastry.de')
            self.assertRegex(text, r'(?m)^www\.audiomonastry\.de \{\n\tredir https://audiomonastry\.de\{uri\} permanent\n\}$')
            self.assertRegex(text, r'(?m)^audiomonastry\.de \{$')
            self.assertEqual(text.count('{'), text.count('}'))

    def test_apex_and_www_follow_app_node(self):
        self.nodes[0]['public_net']['ipv4']['ip'] = '5.9.9.9'
        rows = {row['name']: row for row in dns.plan(self.nodes, [])}
        self.assertEqual(rows['@']['after']['values'], ['5.9.9.9'])
        self.assertEqual(rows['www']['after']['values'], ['5.9.9.9'])
        self.assertEqual(rows['sfu']['role'], 'sfu')

    def test_prune_deletes_only_records_on_addresses_we_no_longer_own(self):
        values = {'@': '91.0.0.1', 'www': '91.0.0.1', 'sfu': '91.0.0.2', 'master': '91.0.0.3'}
        state = {'servers': {'servers': [{'id': 1, 'public_net': {'ipv4': {'ip': '91.0.0.2'}}}, {'id': 2, 'public_net': {'ipv4': None}}]},
                 'primary_ips': {'primary_ips': [
                     {'ip': '91.0.0.1', 'auto_delete': True, 'assignee_id': 99}]},  # Server 99 ist eben geloescht
                 'floating_ips': {'floating_ips': [{'ip': '91.0.0.3'}]}}
        deleted = []

        def request(_token, path, method='GET', body=None):
            if method == 'DELETE':
                return deleted.append(path)
            if path.startswith('zones/'):
                name, rtype = path.split('/')[-2:]
                return {'rrset': {'name': name, 'type': 'A', 'records': [{'value': values[name]}]}} if rtype == 'A' else None
            return state[path.split('?')[0]]
        with unittest.mock.patch.object(dns, 'request', request):
            self.assertEqual(dns.prune('t'), ['@', 'www'])
            self.assertEqual(deleted, ['zones/audiomonastry.de/rrsets/@/A', 'zones/audiomonastry.de/rrsets/www/A'])
            deleted.clear()
            state['primary_ips']['primary_ips'][0]['auto_delete'] = False  # ausdruecklich behalten: gehoert uns weiter
            self.assertEqual(dns.prune('t'), [])
            state['primary_ips'] = {'error': {}}                       # unklarer Bestand: nichts loeschen
            with self.assertRaises(KeyError):
                dns.prune('t')
            self.assertEqual(deleted, [])

    def test_conflicting_record_and_unowned_node_block_before_writes(self):
        with self.assertRaisesRegex(RuntimeError,'CONFLICTING_DNS_RECORDS'):
            dns.plan(self.nodes,[{'name':'sfu','type':'CNAME','records':[]}])
        self.nodes[0]['labels']['app'] = 'other'
        with self.assertRaisesRegex(RuntimeError,'OWNERSHIP'):
            dns.plan(self.nodes,[])


if __name__ == '__main__':
    unittest.main()
