#!/usr/bin/env python3
"""INFRA-HETZNER-027 (2): Portal-konsistente Tokens aus .env.deploy.

Schreibt (nur auf stdout) die Zeilen STUDIO_ACCESS_TOKEN/SCRAPE_TOKEN aus der
Deploy-Env. bring-up-fleet.sh sync_env nutzt das, um auf ALLEN Knoten dieselben
Tokens zu setzen - das Repo-.env haelt davon verschiedene Werte, und der
Portal-Worker validiert gegen die .env.deploy-Variante (gemessen 2026-10-18:
/api/fleet-map 200 nur mit dem .env.deploy-Token).

Die Werte werden nie geloggt: der Aufrufer pipet stdout direkt in eine Datei
bzw. per ssh-stdin auf den Knoten.
"""
from __future__ import annotations

import os
import sys

OVERRIDE_KEYS = (
    "STUDIO_ACCESS_TOKEN",
    "SCRAPE_TOKEN",
    "AI_MODE",
    # ZUK/Apptest 2026-10-24: der SFU-RTP-Runner (origin http://127.0.0.1:8123)
    # braucht einen ACAO-Header - bei LEERER/fehlender Allowlist sendet die
    # Signaling-Logik keinen, der Browser blockt das Polling-XHR
    # ('No Access-Control-Allow-Origin header', xhr poll error, steps=[]).
    # Der Wert steht in .env.deploy (SIGNALING_ALLOWED_ORIGINS=http://127.0.0.1:8123,https://audiomonastry.de).
    "SIGNALING_ALLOWED_ORIGINS",
)

#: Frueher bildete ALIASES CF_DNS_API_TOKEN (Caddy-DNS-01 ueber Cloudflare).
#: Seit 2026-12-13 liegt audiomonastry.de auf Hetzner DNS und Caddy holt die
#: Zertifikate per ACME HTTP-01 mit dem Stock-Image - kein DNS-Token auf Knoten.
ALIASES: dict[str, str] = {}


def main() -> int:
    env_file = os.environ.get("DEPLOY_ENV_FILE", ".env.deploy")
    found: dict[str, str] = {}
    try:
        with open(env_file, encoding="utf-8") as handle:
            for raw in handle:
                line = raw.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, value = line.split("=", 1)
                if value and key not in found and (key in OVERRIDE_KEYS or key in ALIASES.values()):
                    found[key] = value
    except FileNotFoundError:
        print(f"env_token_override: {env_file} nicht gefunden", file=sys.stderr)
        return 1
    for key, source in ALIASES.items():
        if key not in found:
            alias_value = found.get(source) or ""
            if alias_value:
                found[key] = alias_value
    missing = [key for key in OVERRIDE_KEYS if key not in found]
    if missing:
        print(f"env_token_override: fehlt in {env_file}: {', '.join(missing)}", file=sys.stderr)
        return 1
    for key in OVERRIDE_KEYS:
        print(f"{key}={found[key]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
