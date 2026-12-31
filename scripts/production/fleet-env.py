"""Build .env and .env.deploy for bring-up-fleet.sh on a CI runner.

Reads the JSON secret AUDIO_PROD_PROVIDER_ENV and HETZNER_PRODUCTION_TOKEN from
the environment and writes both files with mode 600. No value is printed; newly
generated secrets are registered as GitHub log masks first.

Node .env never receives GPU-provider keys (VAST_API_KEY, AI_POD_TOKEN) or
registry credentials: AI_MODE=off for the Generalprobe.
"""
import json
import os
import base64
import re
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path

DOMAIN = 'audiomonastry.de'
# worker.env fuer edge-1 (Lifecycle-Worker der GPUs); Werte aus eigenen Secrets oder dem Provider-Block.
LIFECYCLE_KEYS = ('VAST_API_KEY', 'AI_POD_TOKEN', 'GHCR_USERNAME', 'GHCR_PASSWORD', 'HF_TOKEN', 'AI_FLEET_WORKER_SECRET',
                  'CFS3_ENDPOINT', 'CFS3_BUCKET', 'CFS3_ACCESS_KEY', 'CFS3_SECRET_KEY',
                  'CFR2_ACCOUNT_ID', 'CFR2_BUCKET', 'CFR2_ACCESS_KEY_ID', 'CFR2_SECRET_ACCESS_KEY')
NOT_ON_NODES = {'VAST_API_KEY', 'AI_POD_TOKEN', 'GHCR_USERNAME', 'GHCR_PASSWORD'}
ALIASES = {
    'SUPABASE_URL': ('SB_URL',),
    'SUPABASE_ANON_PUB': ('SB_PUBLISHABLE',),
    'CFS3_BUCKET': ('VITE_CFS3_BUCKET',),
}


def mask(value):
    if os.environ.get('GITHUB_ACTIONS') == 'true':
        print('::add-mask::' + value, flush=True)


def seal(value, recipient_b64):
    """Encrypt value to an RSA public key (base64 PEM); only its holder can read it."""
    with tempfile.NamedTemporaryFile('wb', suffix='.pem') as pem:
        pem.write(base64.b64decode(recipient_b64))
        pem.flush()
        out = subprocess.run(['openssl', 'pkeyutl', '-encrypt', '-pubin', '-inkey', pem.name,
                              '-pkeyopt', 'rsa_padding_mode:oaep', '-pkeyopt', 'rsa_oaep_md:sha256'],
                             input=value.encode(), capture_output=True, check=True).stdout
    return base64.b64encode(out).decode()


def write(path, values):
    for key, value in values.items():
        if '\n' in value:
            raise SystemExit('FLEET_ENV_MULTILINE_VALUE:' + key)
    Path(path).write_text(''.join(f'{k}={v}\n' for k, v in values.items()), encoding='utf-8')
    os.chmod(path, 0o600)


LEGAL_KEYS = ('LEGAL_NAME', 'LEGAL_STREET', 'LEGAL_CITY', 'LEGAL_COUNTRY', 'LEGAL_EMAIL',
              'LEGAL_PHONE', 'LEGAL_VAT_ID', 'LEGAL_REPRESENT', 'LEGAL_SUPERVISORY')


def private_mode():
    """Privatmodus: nur die Anmeldung ist oeffentlich, Impressum-Angaben sind nicht noetig."""
    value = os.environ.get('STUDIO_PRIVATE_MODE', '').strip().lower()
    if value not in ('', 'on', 'off'):
        raise SystemExit('FLEET_ENV_INVALID:STUDIO_PRIVATE_MODE (on oder off)')
    return value


def legal_values():
    """Impressum-Angaben aus vorhandener Provider-Env und Workflow-Input, nur LEGAL_*-Schluessel."""
    provider = json.loads(os.environ.get('AUDIO_PROD_PROVIDER_ENV') or '{}')
    raw = {k: v for k, v in provider.items() if k in LEGAL_KEYS} if isinstance(provider, dict) else {}
    raw.update({key: os.environ[key] for key in LEGAL_KEYS if os.environ.get(key)})
    if private_mode() == 'on':
        return {}  # Privatmodus: nicht noetig, also auch nicht lesen
    try:
        supplied = json.loads(os.environ.get('LEGAL_JSON') or '{}')
    except ValueError:
        # Ohne Ausnahmetext: der Inhalt ist ein Secret.
        raise SystemExit('FLEET_ENV_INVALID:LEGAL_JSON (kein gueltiges JSON)') from None
    if isinstance(supplied, dict):
        raw.update({k: v for k, v in supplied.items() if k in LEGAL_KEYS})
    return {k: str(v).strip() for k, v in raw.items() if k in LEGAL_KEYS and str(v).strip()}


PLACEHOLDER = re.compile(r'''["']?(?:…|\.{2,}|[-–—_?]+|x{2,}|n/a|tbd|todo\b.*|changeme|<[^<>]*>)["']?''', re.IGNORECASE)
EMAIL = re.compile(r'[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+')
REQUIRED_LEGAL_KEYS = ('LEGAL_NAME', 'LEGAL_STREET', 'LEGAL_CITY', 'LEGAL_COUNTRY', 'LEGAL_EMAIL')


def require_complete_legal(values):
    missing = [key for key in REQUIRED_LEGAL_KEYS if not str(values.get(key) or '').strip()]
    if missing:
        raise SystemExit('FLEET_ENV_MISSING:' + ','.join(missing))
    # Dieselben Regeln wie server/legalPages.ts: Vorlagenreste und kaputte Adressen vor dem
    # Deploy abfangen. Ausgegeben werden nur Schluesselnamen, nie Werte.
    invalid = [key for key in REQUIRED_LEGAL_KEYS if PLACEHOLDER.fullmatch(str(values[key]).strip())]
    if 'LEGAL_EMAIL' not in invalid and not EMAIL.fullmatch(str(values['LEGAL_EMAIL']).strip()):
        invalid.append('LEGAL_EMAIL')
    if invalid:
        raise SystemExit('FLEET_ENV_INVALID:' + ','.join(invalid))


APP_ENV_PREFIXES = ('SB_', 'VITE_SB_', 'SUPABASE_', 'CFS3_', 'CFR2_', 'VITE_CFS3_', 'VITE_CFR2_', 'LEGAL_',
                    'SIGNALING_ALLOWED_ORIGINS', 'SESSION_SECRET')


R2_KEYS = ('CFS3_ENDPOINT', 'CFS3_BUCKET', 'CFS3_ACCESS_KEY', 'CFS3_SECRET_KEY')


R2_HOST = re.compile(r'(?:https://)?([0-9a-f]{32}(?:\.eu|\.fedramp)?\.r2\.cloudflarestorage\.com)(?:/.*)?', re.IGNORECASE)


def own_r2_values():
    """R2-Zugang aus den eigenen GitHub-Secrets; geht vor dem Provider-Block (dort nicht einzeln aenderbar)."""
    values = {key: os.environ.get(key, '').strip() for key in R2_KEYS}
    if values['CFS3_ENDPOINT']:
        # Cloudflare zeigt die Adresse auch mit angehaengtem Bucket an; gebraucht wird nur der Rechnername.
        host = R2_HOST.fullmatch(values['CFS3_ENDPOINT'])
        if not host:
            print(json.dumps({'ignored': 'CFS3_ENDPOINT (keine R2-Adresse, es gilt der Provider-Block)'}), flush=True)
        values['CFS3_ENDPOINT'] = 'https://' + host[1].lower() if host else ''
    for value in filter(None, values.values()):
        mask(value)
    return {key: value for key, value in values.items() if value}


def own_supabase_values(provider):
    """Neue Supabase-Schluessel aus eigenen GitHub-Secrets; ersetzen die alten im Provider-Block unter jedem Namen,
    den die App liest (Reihenfolge: src/config/supabaseKeys.ts)."""
    values = {}
    for secret, prefix, always, others in (
            ('SUPABASE_SECRET', 'sb_secret_', ('SUPABASE_SERVICE_ROLE', 'SUPABASE_SERVICE_ROLE_KEY'),
             ('SB_SERVICE_ROLE', 'SB_SECRET', 'SB_PAT', 'SUPABASE_SERVICE_ROLE_JWT', 'SUPABASE_SECRET', 'SUPABASE_LEGACY_PAT')),
            ('SUPABASE_PUBLISHABLE', 'sb_publishable_', ('SUPABASE_ANON_PUB',),
             ('SB_ANON_PUB', 'SB_PUBLISHABLE', 'SUPABASE_PUBLISHABLE', 'VITE_SB_ANON_PUB', 'VITE_SUPABASE_ANON_PUB'))):
        value = os.environ.get(secret, '').strip()
        if not value:
            continue
        if not value.startswith(prefix):
            raise SystemExit(f'FLEET_ENV_INVALID:{secret} (muss mit {prefix} beginnen)')
        mask(value)
        values.update({name: value for name in always + tuple(n for n in others if provider.get(n))})
    return values


def app_env_values():
    """Werte fuer app-1: erlaubte Datei als Fallback, bestehende Provider-/JSON-Werte als Override.

    Fuer app-legal wird die LEGAL_Whitelist aus der vorhandenen Knoten-Env sicher
    in eine temporaere Datei gelesen; nichts davon wird ausgegeben. Ein expliziter
    Workflow-Input hat Vorrang vor diesen Bestandswerten.
    """
    values = {}
    path = os.environ.get('APP_ENV_FILE')
    if path and Path(path).exists():
        for raw in Path(path).read_text(encoding='utf-8').splitlines():
            if '=' not in raw or raw.lstrip().startswith('#'):
                continue
            key, value = raw.split('=', 1)
            key, value = key.strip(), value.strip()
            if value and key.startswith(APP_ENV_PREFIXES):
                values[key] = value
                mask(value)
    for key, value in own_r2_values().items():
        values.setdefault(key, value)
    values.update(legal_values())
    return values


def lifecycle_path():
    """Ausserhalb des Repos: der Flottenstart kopiert das Repo auf alle Knoten."""
    return Path(os.environ.get('LIFECYCLE_ENV_SOURCE') or Path.home() / '.audiomonastry-lifecycle.env')


def lifecycle_values(provider, node):
    """Umgebung des Lifecycle-Workers auf edge-1; ohne Vast-Schluessel leer (dann kein Worker)."""
    values = {}
    for key in LIFECYCLE_KEYS:
        value = (os.environ.get(key) if key in ('VAST_API_KEY', 'GHCR_USERNAME', 'GHCR_PASSWORD') else '') \
            or provider.get(key) or node.get(key) or ''
        if str(value).strip():
            values[key] = str(value).strip()
    if 'VAST_API_KEY' not in values:
        return {}
    for key in ('VAST_API_KEY', 'GHCR_PASSWORD', 'AI_POD_TOKEN'):
        if key in values:
            mask(values[key])
    return {'VAST_APP_URL': f'https://{DOMAIN}', 'VAST_APP_TOKEN': node['STUDIO_ACCESS_TOKEN'], **values}


def main():
    if '--app-env' in sys.argv:
        values = app_env_values()
        if not values:
            raise SystemExit('FLEET_ENV_MISSING:LEGAL_JSON/APP_ENV_FILE')
        if '--require-legal' in sys.argv:
            require_complete_legal(values)
        if private_mode():
            values['STUDIO_PRIVATE_MODE'] = private_mode()
        write('app.env', values)
        print(json.dumps({'appEnvKeys': sorted(values)}), flush=True)
        return
    if '--legal-only' in sys.argv:
        values = legal_values()
        require_complete_legal(values)
        write('legal.env', values)
        print(json.dumps({'legalKeys': sorted(values)}), flush=True)
        return
    if '--require-legal' in sys.argv:
        if private_mode() == 'on':
            print(json.dumps({'privateMode': True}), flush=True)
            return
        require_complete_legal(app_env_values())
        print(json.dumps({'legalKeys': list(REQUIRED_LEGAL_KEYS)}), flush=True)
        return
    token = os.environ.get('HETZNER_PRODUCTION_TOKEN', '').strip()
    provider = json.loads(os.environ.get('AUDIO_PROD_PROVIDER_ENV') or '{}')
    if not token:
        raise SystemExit('FLEET_ENV_MISSING:HETZNER_PRODUCTION_TOKEN')
    provider.update(own_r2_values())
    provider.update(own_supabase_values(provider))
    # Eigenes Secret hat Vorrang: so lässt sich der Studio-Zugang ändern, ohne den Provider-Block neu zu setzen.
    studio_token = os.environ.get('STUDIO_ACCESS_TOKEN', '').strip()
    if studio_token:
        provider['STUDIO_ACCESS_TOKEN'] = studio_token
    if str(provider.get('STUDIO_ACCESS_TOKEN') or '').strip():
        if not re.fullmatch(r'[A-Za-z0-9._~+/=@%:!*-]{32,}', str(provider['STUDIO_ACCESS_TOKEN']).strip()):
            raise SystemExit('FLEET_ENV_INVALID:STUDIO_ACCESS_TOKEN (mindestens 32 Zeichen: Buchstaben, Ziffern, . _ ~ + / = @ % : ! * -)')
    else:
        recipient = os.environ.get('STUDIO_TOKEN_RECIPIENT', '').strip()
        if not recipient:
            raise SystemExit('FLEET_ENV_MISSING:STUDIO_ACCESS_TOKEN (GitHub-Secret STUDIO_ACCESS_TOKEN)')
        provider['STUDIO_ACCESS_TOKEN'] = secrets.token_hex(32)
        mask(provider['STUDIO_ACCESS_TOKEN'])
        print(json.dumps({'studioTokenGenerated': True,
                          'studioTokenSealed': seal(provider['STUDIO_ACCESS_TOKEN'], recipient)}), flush=True)

    generated = {}
    # ALERT_WEBHOOK_TOKEN: ohne ihn weist die App jeden Alarm von edge-1 mit 401 ab.
    for key in ('SESSION_SECRET', 'SCRAPE_TOKEN', 'TURN_STATIC_AUTH_SECRET', 'AI_FLEET_WORKER_SECRET', 'ALERT_WEBHOOK_TOKEN'):
        if not str(provider.get(key) or '').strip():
            generated[key] = secrets.token_hex(32)
            mask(generated[key])

    node = {'NODE_ENV': 'production', 'PORT': '8080', 'DOMAIN': DOMAIN, 'WWW_DOMAIN': f'www.{DOMAIN}',
            # KI bleibt aus, bis der Startknopf Karten mietet; dann spricht die App mit eigenen Pods.
            'AI_MODE': 'off', 'AI_FLEET_MODE': 'pods', 'STUDIO_SESSION_MODE': 'session',
            # 127.0.0.1:8123 = Origin der lokalen SFU-RTP-Testseite (sfu-rtp-run.mjs);
            # der Handshake bleibt token-pflichtig.
            'SIGNALING_ALLOWED_ORIGINS': f'https://{DOMAIN},https://www.{DOMAIN},http://127.0.0.1:8123'}
    if private_mode():
        node['STUDIO_PRIVATE_MODE'] = private_mode()
    for key, value in provider.items():
        if key == 'STUDIO_PRIVATE_MODE' or key in NOT_ON_NODES or key in LEGAL_KEYS or value in (None, ''):
            continue
        node[key] = str(value).strip()
        for alias in ALIASES.get(key, ()):
            node.setdefault(alias, node[key])
    for key, value in generated.items():
        node.setdefault(key, value)
    for key, value in legal_values().items():
        node.setdefault(key, value)

    deploy = {
        'HCLOUD_TOKEN': token,
        'DEPLOY_DOMAIN': DOMAIN,
        'DEPLOY_SSH_KEY': os.environ.get('DEPLOY_SSH_KEY', str(Path.home() / '.ssh' / 'audiomonastry_ci')),
        'DEPLOY_INSTALL_CADDYFILE': '1',
        # Auf frischen Knoten liegt noch keine .env mit den App-Werten: deploy.sh laedt deshalb die hier gebaute .env hoch
        # (gemessen 2026-12-13: sonst fehlten SESSION_SECRET, Supabase, R2, LEGAL_*).
        'DEPLOY_SYNC_ENV': '1',
        'STUDIO_ACCESS_TOKEN': node['STUDIO_ACCESS_TOKEN'],
        'SCRAPE_TOKEN': node['SCRAPE_TOKEN'],
        'AI_MODE': 'off',
        'SIGNALING_ALLOWED_ORIGINS': node['SIGNALING_ALLOWED_ORIGINS'],
        'TURN_STATIC_AUTH_SECRET': node['TURN_STATIC_AUTH_SECRET'],
    }
    write('.env', node)
    write('.env.deploy', deploy)
    lifecycle = lifecycle_values(provider, node)
    if lifecycle:
        write(lifecycle_path(), lifecycle)
    print(json.dumps({'nodeEnvKeys': sorted(node), 'deployEnvKeys': sorted(deploy),
                      'generated': sorted(generated),
                      'lifecycleEnvKeys': sorted(lifecycle)}), flush=True)


if __name__ == '__main__':
    sys.exit(main())
