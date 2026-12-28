import http.server
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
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


class DeepTestSubdomainTests(unittest.TestCase):
    """Deep-Test-DNS als echter Skriptlauf gegen eine nachgestellte Hetzner-API."""

    def setUp(self):
        prod = {name: {'name': name, 'type': 'A', 'ttl': 300, 'records': [{'value': '9.9.9.9'}]} for name in dns.HOSTS}
        self.zone, self.writes = dict(prod), []
        self.servers = [{'id': i, 'name': f'audiomonastry-{role}-1', 'status': 'running',
                         'labels': {'app': 'audiomonastry', 'role': role}, 'public_net': {'ipv4': {'ip': f'5.5.5.{i}'}}}
                        for i, role in enumerate(('app', 'sfu', 'media', 'edge'), 1)]
        test = self

        class Api(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def answer(self, method):
                body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or '{}')
                path = self.path.split('?')[0]
                if method != 'GET':
                    test.writes.append((method, path))
                code, reply = 200, {}
                if path == '/v1/servers':
                    reply = {'servers': test.servers}
                elif path in ('/v1/primary_ips', '/v1/floating_ips'):
                    reply = {path.rsplit('/', 1)[1]: []}
                elif path.endswith('/rrsets') and method == 'POST':
                    test.zone[body['name']] = body
                elif '/rrsets/' in path:
                    name, rtype = path.split('/rrsets/')[1].split('/')[:2]
                    if rtype != 'A' or name not in test.zone:
                        code = 404
                    elif method == 'DELETE':
                        del test.zone[name]
                    elif path.endswith('set_records'):
                        test.zone[name]['records'] = body['records']
                    elif path.endswith('change_ttl'):
                        test.zone[name]['ttl'] = body['ttl']
                    else:
                        reply = {'rrset': test.zone[name]}
                elif path == '/v1/zones/audiomonastry.de':
                    reply = {'zone': {'name': 'audiomonastry.de'}}
                raw = json.dumps(reply).encode()
                self.send_response(code)
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self): self.answer('GET')
            def do_POST(self): self.answer('POST')
            def do_DELETE(self): self.answer('DELETE')

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Api)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def run_dns(self, *args):
        env = {'PATH': os.environ['PATH'], 'HCLOUD_TOKEN': 'test', 'no_proxy': '*',
               'HCLOUD_API_BASE': f'http://127.0.0.1:{self.server.server_port}/v1'}
        return subprocess.run([sys.executable, ROOT / 'scripts/production/wire-dns.py', *args], cwd=self.tmp.name,
                              env=env, capture_output=True, text=True, timeout=60)

    def values(self):
        return {name: rr['records'][0]['value'] for name, rr in self.zone.items()}

    def test_subdomain_sets_and_removes_only_test_names(self):
        production = {name: '9.9.9.9' for name in dns.HOSTS}
        done = self.run_dns('--apply', '--subdomain', 'deeptest')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.values(), {**production, 'deeptest': '5.5.5.1', 'www.deeptest': '5.5.5.1',
                                         'sfu.deeptest': '5.5.5.2', 'master.deeptest': '5.5.5.3'})
        self.writes.clear()
        self.assertEqual(self.run_dns('--apply', '--subdomain', 'deeptest').returncode, 0)
        self.assertEqual(self.writes, [])                                    # zweiter Lauf schreibt nichts
        self.servers.clear()                                                 # Flotte geloescht
        self.assertEqual(self.run_dns('--prune', '--subdomain', 'deeptest').returncode, 0)
        self.assertEqual(self.values(), production)

    def test_scope_guard_refuses_production_and_foreign_names_before_any_write(self):
        for bad in ('www', 'sfu', 'master', '@', '', 'a.b', 'Deep', '*', 'x/../sfu'):
            for mode in ('--apply', '--prune'):
                done = self.run_dns(mode, '--subdomain', bad)
                self.assertNotEqual(done.returncode, 0, bad)
                self.assertIn('DNS_SCOPE_INVALID', done.stderr, bad)
        self.assertEqual(self.writes, [])

    def test_fleet_start_stays_in_the_test_subdomain(self):
        text = (ROOT / 'scripts/hetzner/bring-up-fleet.sh').read_text()
        function = re.search(r'(?ms)^dns_subdomain\(\) \{.*?^\}', text).group()
        scope = lambda domain: subprocess.run(['bash', '-c', function + '\ndns_subdomain "$1"', '_', domain], capture_output=True, text=True)
        self.assertEqual((scope('audiomonastry.de').returncode, scope('audiomonastry.de').stdout), (0, ''))
        self.assertEqual(scope('deeptest.audiomonastry.de').stdout.strip(), 'deeptest')
        self.assertNotEqual(scope('fremd.example').returncode, 0)
        self.assertNotIn('"https://sfu.audiomonastry.de"', text)              # SFU-Test folgt $DOMAIN

    def test_clients_get_an_https_sfu_address_in_production_and_in_the_test_subdomain(self):
        text = (ROOT / 'scripts/hetzner/bring-up-fleet.sh').read_text()
        function = re.search(r'(?ms)^dns_subdomain\(\) \{.*?^\}', text).group()
        block = re.search(r'(?ms)^SFU_ENV="".*?^fi$', text).group()
        stubs = 'python3() { :; }; ssh_host() { echo "SSH $2"; }; SFU_IP=192.0.2.7; DOMAIN="$1"\n'
        for domain, expected in (('audiomonastry.de', 'https://sfu.audiomonastry.de'),
                                 ('deeptest.audiomonastry.de', 'https://sfu.deeptest.audiomonastry.de'), ('fremd.example', '')):
            out = subprocess.run(['bash', '-uc', stubs + function + '\n' + block + '\necho "ENV[$SFU_ENV]"', '_', domain],
                                 capture_output=True, text=True).stdout
            self.assertIn(f'ENV[SFU_PUBLIC_URL={expected} ]' if expected else 'ENV[]', out)
            self.assertEqual(f'SFU_HOST=sfu.{domain} ' in out, bool(expected))

    def test_smoke_test_rejects_an_http_sfu_address_behind_https(self):
        with tempfile.TemporaryDirectory() as root:
            stub = Path(root) / 'curl'
            stub.write_text('#!/bin/sh\necho "{\\"sfu\\":{\\"url\\":\\"$SFU\\"},\\"turn\\":{\\"available\\":true}}"\n')
            stub.chmod(0o755)
            for base, sfu, ok in (('https://a.example', 'https://sfu.a.example', True), ('https://a.example', 'http://192.0.2.7', False),
                                  ('http://localhost:8080', 'http://192.0.2.7', True)):
                done = subprocess.run(['bash', str(ROOT / 'scripts/hetzner/smoke-test.sh'), base], capture_output=True, text=True,
                                      env={'PATH': f"{root}:{os.environ['PATH']}", 'SFU': sfu})
                self.assertEqual(done.returncode == 0, ok, done.stderr)

    def test_t2_stops_before_provisioning_on_production_name_or_running_fleet(self):
        text = (ROOT / 'scripts/hetzner/deep-test-run.sh').read_text()
        functions = '\n'.join(re.search(rf'(?ms)^{name}\(\) \{{.*?^\}}', text).group() for name in ('fleet_servers', 't2'))
        stubs = ('log() { :; }; curl() { printf "%s" "$ANSWER"; }; bash() { echo PROVISION; return 1; }; '
                 'DNS_DOMAIN=audiomonastry.de; SUBDOMAIN=deeptest; HCLOUD_TOKEN=x; ')

        def t2(domain, answer):
            with tempfile.TemporaryDirectory() as root:
                return subprocess.run(['bash', '-c', stubs + functions + '\nt2'], capture_output=True, text=True, timeout=30,
                                      env={'PATH': os.environ['PATH'], 'RUNROOT': root, 'DEPLOY_DOMAIN': domain, 'ANSWER': answer}).stdout
        free = '{"servers":[{"name":"pa-test-01"}]}'
        self.assertIn('PROVISION', t2('deeptest.audiomonastry.de', free))
        for domain, answer in (('audiomonastry.de', free), ('sfu.audiomonastry.de', free), ('x.fremd.example', free),
                               ('deeptest.audiomonastry.de', '{"servers":[{"name":"audiomonastry-app-1"}]}'),
                               ('deeptest.audiomonastry.de', '{"error":{}}'), ('deeptest.audiomonastry.de', '')):
            out = t2(domain, answer)
            self.assertIn('ABBRUCH-KRITERIUM', out, domain + answer)
            self.assertNotIn('PROVISION', out)


if __name__ == '__main__':
    unittest.main()
