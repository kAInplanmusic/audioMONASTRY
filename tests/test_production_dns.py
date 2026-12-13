import importlib.util
from pathlib import Path
import unittest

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

    def test_apex_and_www_follow_app_node(self):
        self.nodes[0]['public_net']['ipv4']['ip'] = '5.9.9.9'
        rows = {row['name']: row for row in dns.plan(self.nodes, [])}
        self.assertEqual(rows['@']['after']['values'], ['5.9.9.9'])
        self.assertEqual(rows['www']['after']['values'], ['5.9.9.9'])
        self.assertEqual(rows['sfu']['role'], 'sfu')

    def test_conflicting_record_and_unowned_node_block_before_writes(self):
        with self.assertRaisesRegex(RuntimeError,'CONFLICTING_DNS_RECORDS'):
            dns.plan(self.nodes,[{'name':'sfu','type':'CNAME','records':[]}])
        self.nodes[0]['labels']['app'] = 'other'
        with self.assertRaisesRegex(RuntimeError,'OWNERSHIP'):
            dns.plan(self.nodes,[])


if __name__ == '__main__':
    unittest.main()
