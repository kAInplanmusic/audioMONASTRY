"""app-update tauscht nur dist/. Bricht ab, wenn seit dem laufenden Commit mehr nötig ist.

Aufruf: app-update-scope.py <laufender-commit>   (braucht die Git-Historie)
"""
import json
import subprocess
import sys

# Alles, was Dockerfile.hetzner und die Compose-Dateien neben dist/ auf den Knoten bringen.
OUTSIDE_DIST = ('services/', 'Dockerfile.hetzner', 'docker-compose', 'Caddyfile', 'scripts/hetzner/Caddyfile')


def runtime_packages(lock):
    """Pfad -> Version aller Pakete, die `npm prune --omit=dev` übrig lässt."""
    return {path: entry.get('version') for path, entry in lock.get('packages', {}).items()
            if path and not entry.get('dev')}


def reasons(changed_files, old_lock, new_lock):
    found = [name for name in changed_files if name.startswith(OUTSIDE_DIST)]
    old, new = runtime_packages(old_lock), runtime_packages(new_lock)
    return found + ['npm: ' + path.removeprefix('node_modules/')
                    for path in sorted(old.keys() | new.keys()) if old.get(path) != new.get(path)]


def git(*args):
    return subprocess.check_output(['git', *args], text=True)


def main(live):
    try:
        git('rev-parse', '--verify', '--quiet', live + '^{commit}')
    except subprocess.CalledProcessError:
        print(f'Laufender Commit {live!r} ist nicht in der Historie: Umfang nicht prüfbar, bitte mode=deploy.')
        return 1
    found = reasons(git('diff', '--name-only', live, 'HEAD').splitlines(),
                    json.loads(git('show', live + ':package-lock.json')),
                    json.loads(git('show', 'HEAD:package-lock.json')))
    if found:
        print('app-update reicht nicht, es tauscht nur dist/. Bitte mode=deploy. Betroffen:')
        print('\n'.join('  ' + item for item in found[:40]))
        return 1
    print(f'app-update reicht: seit {live} nur Änderungen in dist/.')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1] if len(sys.argv) > 1 else ''))
