"""Schaltet ausgeschaltete Server der bestehenden Flotte wieder ein. Legt nichts an, loescht nichts.

Hetzner berechnet auch ausgeschaltete Server, das Einschalten kostet daher nichts zusaetzlich.
"""
import json
import os
import time
import urllib.request

ROLES = ('app', 'sfu', 'media', 'edge')
API = 'https://api.hetzner.cloud/v1/'


def call(method, path):
    request = urllib.request.Request(API + path, method=method, data=b'{}' if method == 'POST' else None, headers={
        'Authorization': 'Bearer ' + os.environ['HCLOUD_TOKEN'], 'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=30) as response:
        return json.load(response)


def main(api=call, sleep=time.sleep, attempts=30):
    names = ['audiomonastry-' + role + '-1' for role in ROLES]

    def state():
        return {s['name']: s for s in api('GET', 'servers?per_page=50')['servers'] if s['name'] in names}
    servers = state()
    missing = [name for name in names if name not in servers]
    woken = [name for name in names if name in servers and servers[name]['status'] == 'off']
    for name in woken:
        api('POST', f"servers/{servers[name]['id']}/actions/poweron")
    for _ in range(attempts):
        servers = state()
        if all(s['status'] == 'running' for s in servers.values()):
            break
        sleep(5)
    print(json.dumps({'woken': woken, 'missing': missing, 'status': {n: s['status'] for n, s in servers.items()}}), flush=True)
    return 0 if not missing and all(s['status'] == 'running' for s in servers.values()) else 1


if __name__ == '__main__':
    raise SystemExit(main())
