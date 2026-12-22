"""Lässt ein Ausrollen nur zu, wenn die Pflicht-Checks aus ci.yml für genau diesen Commit grün sind.

Nur lesend (GitHub-API). Läuft in production-deploy.yml ausschließlich vor den Modi, die neuen Code
ausrollen; Rückweg, Prüfung, Abbau und Sicherung dürfen nie an CI hängen.
"""
import json
import os
import sys
import urllib.request

REQUIRED = ('verify', 'weight-assets', 'browser-audio-smoke', 'Verify Summary')


def problems(check_runs):
    """Je Pflicht-Check zählt der neueste Lauf von GitHub Actions; fehlend/laufend/abgebrochen ist nicht grün."""
    latest = {}
    for run in check_runs:
        if (run.get('app') or {}).get('slug') != 'github-actions':
            continue
        if run['name'] not in latest or run['id'] > latest[run['name']]['id']:
            latest[run['name']] = run
    found = []
    for name in REQUIRED:
        run = latest.get(name)
        if run is None:
            found.append(f'{name}: kein Lauf für diesen Commit')
        elif run.get('status') != 'completed':
            found.append(f'{name}: läuft noch ({run.get("status")})')
        elif run.get('conclusion') != 'success':
            found.append(f'{name}: {run.get("conclusion")}')
    return found


def fetch(repo, sha, token):
    runs, page = [], 1
    while True:
        request = urllib.request.Request(
            f'https://api.github.com/repos/{repo}/commits/{sha}/check-runs?per_page=100&page={page}',
            headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json'})
        with urllib.request.urlopen(request, timeout=30) as response:
            data = json.load(response)
        runs += data['check_runs']
        if not data['check_runs'] or len(runs) >= data['total_count']:
            return runs
        page += 1


def main():
    sha = os.environ['GITHUB_SHA']
    found = problems(fetch(os.environ['GITHUB_REPOSITORY'], sha, os.environ['GITHUB_TOKEN']))
    if found:
        print(f'Commit {sha[:8]} wird nicht ausgerollt, Pflicht-Checks sind nicht grün:')
        print('\n'.join('  ' + item for item in found))
        print('Abhilfe: CI abwarten oder reparieren (ohne PR: Workflow ci.yml von Hand auf dem Branch starten).')
        return 1
    print(f'Pflicht-Checks für {sha[:8]} sind grün: ' + ', '.join(REQUIRED))
    return 0


if __name__ == '__main__':
    sys.exit(main())
