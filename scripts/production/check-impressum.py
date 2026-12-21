"""Prueft /impressum und /datenschutz der laufenden App; Exit 1 bei fehlenden Pflichtangaben.

Aufruf: python3 scripts/production/check-impressum.py [https://audiomonastry.de]
Gibt nur Status aus, nie Seiteninhalte.
"""
import sys
import time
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
    raise SystemExit(main(sys.argv[1] if len(sys.argv) > 1 else 'https://audiomonastry.de'))
