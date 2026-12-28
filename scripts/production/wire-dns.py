"""Reconcile only the production host records (Hetzner Cloud DNS) against owned live nodes.

DNS fuer audiomonastry.de liegt seit 2026-12-13 im Hetzner-Cloud-DNS desselben
Projekts wie die Server (Betreiberentscheidung). Ein Token (HETZNER_PRODUCTION_TOKEN)
reicht fuer Server und Zone; Cloudflare ist nicht mehr im Pfad.
"""
import argparse
import ipaddress
import json
import os
from pathlib import Path
import re
import urllib.error
import urllib.parse
import urllib.request

DOMAIN = 'audiomonastry.de'
# RRSet-Name (Hetzner: '@' ist der Apex) -> Rolle des Knotens
HOSTS = {'@': 'app', 'www': 'app', 'sfu': 'sfu', 'master': 'media'}
TTL = 300


def scoped_hosts(subdomain):
    """Hosts einer Testflotte: dieselben Rollen unter <sub>.DOMAIN; Produktionsnamen sind nie dabei."""
    if not re.fullmatch(r'[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?', subdomain) or subdomain in HOSTS:
        raise RuntimeError('DNS_SCOPE_INVALID:' + subdomain)
    return {subdomain if name == '@' else name + '.' + subdomain: role for name, role in HOSTS.items()}


API = os.environ.get('HCLOUD_API_BASE', 'https://api.hetzner.cloud/v1').rstrip('/') + '/'


def request(token, path, method='GET', body=None):
    req = urllib.request.Request(API + path, method=method,
        headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'},
        data=None if body is None else json.dumps(body).encode())
    try:
        with urllib.request.urlopen(req, timeout=30) as response:
            raw = response.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        if error.code == 404 and method == 'GET':
            return None
        raise RuntimeError('HETZNER_DNS_REQUEST_REJECTED:' + str(error.code)) from None


def plan(servers, records, hosts=HOSTS):
    """records: Liste von RRSets {name, type, ttl, records:[{value}]} der Zone."""
    result = []
    for name, role in hosts.items():
        nodes = [s for s in servers if s['name'] == 'audiomonastry-' + role + '-1']
        if len(nodes) != 1 or nodes[0]['status'] != 'running' or any(
                nodes[0]['labels'].get(k) != v for k, v in {'app':'audiomonastry','role':role}.items()):
            raise RuntimeError('PRODUCTION_NODE_OWNERSHIP_OR_READINESS_FAILED:' + role)
        address = nodes[0]['public_net']['ipv4']['ip']
        if not ipaddress.IPv4Address(address).is_global:
            raise RuntimeError('PRODUCTION_NODE_ADDRESS_INVALID:' + role)
        matches = [r for r in records if r['name'] == name]
        if any(r['type'] not in ('A', 'AAAA') for r in matches):
            raise RuntimeError('CONFLICTING_DNS_RECORDS:' + name)
        old = next((r for r in matches if r['type'] == 'A'), None)
        values = [row['value'] for row in old['records']] if old else []
        result.append({'name':name, 'role':role, 'exists':old is not None,
            'before': {'type':'A', 'values':values, 'ttl':old.get('ttl')} if old else None,
            'after': {'type':'A', 'values':[address], 'ttl':TTL},
            'changed': old is None or values != [address] or old.get('ttl') != TTL})
    return result


def zone_records(token, hosts=HOSTS):
    records = []
    for name in hosts:
        for rtype in ('A', 'AAAA', 'CNAME'):
            data = request(token, 'zones/' + DOMAIN + '/rrsets/' + urllib.parse.quote(name, safe='@') + '/' + rtype)
            if data and data.get('rrset'):
                records.append(data['rrset'])
    return records


def owned_addresses(token):
    """Alle IPv4 des Projekts. Fehlt eine Liste, KeyError: dann wird nichts geloescht."""
    servers = request(token, 'servers?per_page=50')['servers']
    found = {s['public_net']['ipv4']['ip'] for s in servers if s['public_net'].get('ipv4')}
    found |= {item['ip'] for item in request(token, 'floating_ips?per_page=50')['floating_ips']}
    # Nach dem Loeschen eines Servers steht seine Adresse (auto_delete) noch kurz in der Liste, obwohl sie
    # gerade verfaellt (gemessen 2026-12-27). Nur ausdruecklich behaltene Adressen zaehlen ohne Server.
    live = {s['id'] for s in servers}
    found |= {item['ip'] for item in request(token, 'primary_ips?per_page=50')['primary_ips']
              if not item.get('auto_delete') or item.get('assignee_id') in live}
    return found


def prune(token, hosts=HOSTS):
    """A-Records der festen Hosts loeschen, die auf abgegebene Adressen zeigen.

    Wer die Adresse als Naechster bekommt, koennte sonst ein gueltiges Zertifikat fuer die Domain holen
    und Logins abgreifen. `--apply` legt die Records beim naechsten Flottenstart neu an.
    """
    owned = owned_addresses(token)
    stale = [r['name'] for r in zone_records(token, hosts)
             if r['type'] == 'A' and not {row['value'] for row in r['records']} & owned]
    for name in stale:
        request(token, f"zones/{DOMAIN}/rrsets/{urllib.parse.quote(name, safe='@')}/A", 'DELETE')
    return stale


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--prune', action='store_true', help='nur Records auf abgegebene Adressen loeschen')
    parser.add_argument('--subdomain', help='Testflotte: nur <sub>, www/sfu/master.<sub> statt der Produktionsnamen')
    args = parser.parse_args()
    hosts = HOSTS if args.subdomain is None else scoped_hosts(args.subdomain)
    token = os.environ.get('HETZNER_PRODUCTION_TOKEN') or os.environ.get('HCLOUD_TOKEN')
    if not token:
        raise RuntimeError('HETZNER_PRODUCTION_TOKEN_MISSING')
    if not request(token, 'zones/' + DOMAIN):
        raise RuntimeError('PRODUCTION_ZONE_MISSING')
    if args.prune:
        print('DNS: verwaiste A-Records geloescht: ' + (', '.join(prune(token, hosts)) or 'keine'))
        return
    servers = request(token, 'servers?per_page=50')['servers']
    changes = plan(servers, zone_records(token, hosts), hosts)
    report = {'applied':args.apply, 'zone':DOMAIN, 'provider':'hetzner-cloud-dns',
              'records':changes, 'onlyProductionHostRecords':args.subdomain is None}
    # Persist the complete before/after plan before the first reversible write.
    output = Path('production-evidence')
    output.mkdir(exist_ok=True)
    evidence = output / ('dns.json' if args.subdomain is None else 'dns-' + args.subdomain + '.json')
    evidence.write_text(json.dumps(report, indent=2) + '\n')
    if args.apply:
        for item in changes:
            if not item['changed']:
                continue
            body = {'records': [{'value': v} for v in item['after']['values']]}
            name = urllib.parse.quote(item['name'], safe='@')
            if item['exists']:
                request(token, f'zones/{DOMAIN}/rrsets/{name}/A/actions/set_records', 'POST', body)
                request(token, f'zones/{DOMAIN}/rrsets/{name}/A/actions/change_ttl', 'POST', {'ttl': TTL})
            else:
                request(token, f'zones/{DOMAIN}/rrsets', 'POST',
                        {'name': item['name'], 'type': 'A', 'ttl': TTL, **body})
        if any(item['changed'] for item in plan(servers, zone_records(token, hosts), hosts)):
            raise RuntimeError('DNS_POSTWRITE_VERIFICATION_FAILED')
        report['verificationPassed'] = True
        evidence.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
