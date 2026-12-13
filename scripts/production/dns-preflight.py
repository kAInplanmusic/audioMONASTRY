"""Read-only DNS inventory for the production hosts (Hetzner Cloud DNS, audiomonastry.de).

Seit 2026-12-13 liegt die Zone im Hetzner-Cloud-DNS (Betreiberentscheidung);
Cloudflare-DNS und die Portal-Worker-Route sind nicht mehr Teil des Pfads.
Liest nur, schreibt nie.
"""
import json
import os
import urllib.error
import urllib.parse
import urllib.request

DOMAIN = 'audiomonastry.de'
HOSTS = ('@', 'www', 'sfu', 'master')
API = 'https://api.hetzner.cloud/v1/'


def main():
    token = os.environ.get('HETZNER_PRODUCTION_TOKEN') or os.environ.get('HCLOUD_TOKEN')
    report = {'dnsWriteAttempted': False, 'provider': 'hetzner-cloud-dns', 'zone': DOMAIN,
              'credentialConfigured': bool(token), 'records': []}

    def get(path):
        request = urllib.request.Request(API + path, headers={'Authorization': 'Bearer ' + token})
        with urllib.request.urlopen(request, timeout=20) as response:
            return json.load(response)

    if token:
        try:
            zone = get('zones/' + DOMAIN)['zone']
            report.update(zoneVisible=True, zoneStatus=zone.get('status'),
                          nameservers=(zone.get('authoritative_nameservers') or {}).get('assigned'),
                          registrar=zone.get('registrar'))
            for name in HOSTS:
                for rtype in ('A', 'AAAA', 'CNAME'):
                    try:
                        rrset = get('zones/' + DOMAIN + '/rrsets/' + urllib.parse.quote(name, safe='@') + '/' + rtype)['rrset']
                    except urllib.error.HTTPError as exc:
                        if exc.code == 404:
                            continue
                        raise
                    report['records'].append({'name': name, 'type': rtype, 'ttl': rrset.get('ttl'),
                                              'values': [row['value'] for row in rrset.get('records', [])]})
        except urllib.error.HTTPError as exc:
            report.update(zoneVisible=False, httpStatus=exc.code)
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
