"""Prueft die oeffentliche Seite der laufenden App.

STUDIO_PRIVATE_MODE=on: ohne Zugang ist nur die Anmeldung sichtbar, alles andere ist zu.
Sonst: /impressum und /datenschutz der laufenden App; Exit 1 bei fehlenden Pflichtangaben.

Aufruf: python3 scripts/production/check-impressum.py [https://audiomonastry.de]
Gibt nur Status aus, nie Seiteninhalte.
"""
import os
import sys
import time
import urllib.error
import urllib.request

PAGES = (('/impressum', '<h1>Impressum</h1>'), ('/datenschutz', '<h1>Datenschutzerklärung</h1>'))


def problem(html, heading):
    """Grund als Text oder None, wenn die Seite vollstaendig ist."""
    if heading not in html:
        return 'Antwort ist nicht die erwartete Seite'
    if 'Diese Seite ist noch unvollständig.' in html:
        return 'Pflichtangaben fehlen'
    return None


def fetch(url):
    with urllib.request.urlopen(url, timeout=15) as response:
        return response.read().decode('utf-8')


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def probe(url):
    """(Status, Location, X-Robots-Tag) ohne Weiterleitung und ohne Zugang."""
    try:
        response = urllib.request.build_opener(_NoRedirect).open(
            urllib.request.Request(url, headers={'Accept': 'text/html'}), timeout=15)
    except urllib.error.HTTPError as exc:
        response = exc
    with response:
        return response.status, response.headers.get('Location') or '', response.headers.get('X-Robots-Tag') or ''


# Pfad -> (erlaubter Status, Beginn des Weiterleitungsziels)
PRIVATE = {'/login': (200, ''), '/': (302, '/login'), '/index.html': (302, '/login'), '/impressum': (404, ''),
           '/datenschutz': (404, ''), '/api/library': (401, ''),
           '/gibt-es-nicht.txt': (302, '/login'), '/socket.io/': (302, '/login')}


def private_main(base, attempts=30, pause=5, get=probe, sleep=time.sleep):
    failed = False
    for path, (want, target) in PRIVATE.items():
        reason = 'nicht erreichbar'
        for attempt in range(attempts):
            if attempt:
                sleep(pause)
            try:
                status, location, robots = get(base.rstrip('/') + path)
            except Exception as exc:  # noqa: BLE001 - App startet noch oder Netzfehler
                reason = 'nicht erreichbar (' + type(exc).__name__ + ')'
                continue
            if status >= 500:
                reason = f'HTTP {status}'
                continue
            if status != want or not location.startswith(target):
                reason = f'HTTP {status} statt {want}'
            elif path == '/login' and 'noindex' not in robots:
                reason = 'Suchmaschinen nicht ausgesperrt'
            else:
                reason = None
            break
        print(path + ': ' + (reason or 'wie erwartet'), flush=True)
        failed = failed or reason is not None
    return 1 if failed else 0


def main(base, attempts=30, pause=5, get=fetch, sleep=time.sleep):
    failed = False
    for path, heading in PAGES:
        reason = 'nicht erreichbar'
        for attempt in range(attempts):
            if attempt:
                sleep(pause)
            try:
                reason = problem(get(base.rstrip('/') + path), heading)
                break
            except Exception as exc:  # noqa: BLE001 - App startet noch oder Netzfehler
                reason = 'nicht erreichbar (' + type(exc).__name__ + ')'
        print(path + ': ' + (reason or 'vollstaendig'), flush=True)
        failed = failed or reason is not None
    return 1 if failed else 0


if __name__ == '__main__':
    check = private_main if os.environ.get('STUDIO_PRIVATE_MODE') == 'on' else main
    raise SystemExit(check(sys.argv[1] if len(sys.argv) > 1 else 'https://audiomonastry.de'))
