#!/usr/bin/env bash
# =============================================================================
# cert-renewal-hook.sh – coturn neu starten, wenn Caddy-Zertifikate erneuert wurden
# =============================================================================
# Cronjob auf dem SFU-Knoten (alle 12h empfohlen):
#   0 */12 * * * /opt/audiomonastry/scripts/hetzner/cert-renewal-hook.sh >> /var/log/cert-renewal.log 2>&1
#
# Was es tut:
# 1. Prueft die mtime der Caddy-Zertifikate fuer die SFU-Domain (aus $SFU_HOST oder
#    Standard sfu.audiomonastry.de) in ./certs/<domain>/<domain>.crt
# 2. Vergleicht mit gespeicherter mtime (./runtime/coturn/last-cert-mtime)
# 3. Wenn neuer: `docker compose ... restart coturn` und mtime aktualisieren
#
# Voraussetzungen:
# - Läuft AUF dem SFU-Knoten im Repo-Verzeichnis (/opt/audiomonastry)
# - docker compose Dateien: docker-compose.hetzner.yml, docker-compose.sfu.yml, docker-compose.turn.yml
# - COMPOSE_PROJECT_NAME gesetzt (wie in bring-up-fleet.sh: FLEET_COMPOSE_PROJECT)
# =============================================================================

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

# SFU-Host aus .env oder Default
SFU_HOST="${SFU_HOST:-$(grep '^SFU_HOST=' .env 2>/dev/null | cut -d= -f2-)}"
SFU_HOST="${SFU_HOST:-sfu.audiomonastry.de}"

# Compose-Projektname (wie in bring-up-fleet.sh)
FLEET_COMPOSE_PROJECT="${FLEET_COMPOSE_PROJECT:-audiomonastry-fleet}"

CERT_FILE="./certs/${SFU_HOST}/${SFU_HOST}.crt"
MTIME_FILE="./runtime/coturn/last-cert-mtime"
COMPOSE_FILES="-f docker-compose.hetzner.yml -f docker-compose.sfu.yml -f docker-compose.turn.yml"

if [[ ! -f "$CERT_FILE" ]]; then
  echo "$(date -Is) Zertifikat nicht gefunden: $CERT_FILE (wartet auf ersten ACME-Erfolg)"
  exit 0
fi

current_mtime=$(stat -c '%Y' "$CERT_FILE" 2>/dev/null || stat -f '%m' "$CERT_FILE" 2>/dev/null)
last_mtime=0
[[ -f "$MTIME_FILE" ]] && last_mtime=$(cat "$MTIME_FILE" 2>/dev/null || echo 0)

if [[ "$current_mtime" -gt "$last_mtime" ]]; then
  echo "$(date -Is) Zertifikat aktualisiert (mtime $last_mtime -> $current_mtime), starte coturn neu..."
  if COMPOSE_PROJECT_NAME="$FLEET_COMPOSE_PROJECT" docker compose $COMPOSE_FILES restart coturn; then
    echo "$current_mtime" > "$MTIME_FILE"
    echo "$(date -Is) coturn erfolgreich neu gestartet, mtime gespeichert."
  else
    echo "$(date -Is) FEHLER: coturn restart fehlgeschlagen" >&2
    exit 1
  fi
else
  echo "$(date -Is) Zertifikat unveraendert (mtime $current_mtime), nichts zu tun."
fi