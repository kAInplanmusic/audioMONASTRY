#!/usr/bin/env python3
"""Gibt genau eine reservierte Floating-IP frei (Betreiber 2026-12-23: kostet, ohne Funktion).

Aufruf: release-floating-ip.py <IPv4>. Loescht nur, wenn die Adresse genau passt, zu
audioMONASTRY gehoert, keinem Server zugeordnet und nicht geschuetzt ist. Unwiederbringlich.
"""
import ipaddress
import json
import os
import sys
import urllib.request

API = 'https://api.hetzner.cloud/v1'


def call(method: str, path: str) -> dict:
    req = urllib.request.Request(API + path, method=method,
                                 headers={'Authorization': f"Bearer {os.environ['HCLOUD_TOKEN']}"})
    with urllib.request.urlopen(req, timeout=30) as res:
        return json.loads(res.read() or b'{}')


def choose(items: list, ip: str) -> dict:
    """Die eine passende Adresse; sonst Abbruch mit Grund."""
    hits = [i for i in items if i.get('ip') == ip]
    if len(hits) != 1:
        raise SystemExit(f'{ip}: {len(hits)} Treffer, nichts geloescht.')
    hit = hits[0]
    own = (hit.get('labels') or {}).get('app') == 'audiomonastry' or str(hit.get('name') or '').startswith('audiomonastry')
    if not own:
        raise SystemExit(f"{ip} ({hit.get('name')}) gehoert nicht erkennbar zu audioMONASTRY, nichts geloescht.")
    if hit.get('server'):
        raise SystemExit(f"{ip} ist Server {hit['server']} zugeordnet, nichts geloescht.")
    if (hit.get('protection') or {}).get('delete'):
        raise SystemExit(f'{ip} ist gegen Loeschen geschuetzt, nichts geloescht.')
    return hit


def main(argv: list) -> int:
    if len(argv) != 1:
        raise SystemExit('Aufruf: release-floating-ip.py <IPv4>')
    ip = str(ipaddress.IPv4Address(argv[0].strip()))
    hit = choose(call('GET', '/floating_ips?per_page=50')['floating_ips'], ip)
    call('DELETE', f"/floating_ips/{hit['id']}")
    rest = [i['ip'] for i in call('GET', '/floating_ips?per_page=50')['floating_ips']]
    if ip in rest:
        raise SystemExit(f'{ip} ist nach dem Loeschen noch vorhanden.')
    print(f"{ip} ({hit.get('name')}) freigegeben. Verbleibende Floating-IPs: {', '.join(rest) or 'keine'}")
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
