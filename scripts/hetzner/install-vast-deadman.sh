#!/usr/bin/env bash
# Installiert den Toten-Mann-Schalter der Vast-Flotte (scripts/vast-deadman.py).
#
# Auf einem EIGENEN Rechner ausführen: nicht app-1, sfu-1, media-1, edge-1 und nicht der
# Knoten des Lifecycle-Workers. Ein Hetzner-Server dafür darf NICHT das Label
# app=audiomonastry tragen, sonst löscht ihn der reguläre Flottenabbau mit.
#
#   sudo install -d -m 700 /etc/audiomonastry-deadman
#   sudo nano /etc/audiomonastry-deadman/deadman.env     # VAST_API_KEY, VAST_APP_URL, DEADMAN_SCRAPE_TOKEN
#   sudo bash scripts/hetzner/install-vast-deadman.sh
#
# Exit: 0 installiert, 2 Zugangsdatei fehlt/unvollständig, 3 falscher Rechner.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ENV_FILE="${DEADMAN_ENV_FILE:-/etc/audiomonastry-deadman/deadman.env}"
UNIT_DIR="${DEADMAN_UNIT_DIR:-/etc/systemd/system}"
APP_DIR="${DEADMAN_APP_DIR:-/opt/audiomonastry}"
NAME=audiomonastry-vast-deadman

if [[ -d "$APP_DIR" || -e /etc/systemd/system/audiomonastry-idle-shutdown.timer ]]; then
  echo "FEHLER: Das ist ein Flotten-Knoten ($APP_DIR). Der Schalter muss unabhängig davon laufen." >&2
  exit 3
fi
[[ -f "$ENV_FILE" ]] || { echo "FEHLER: $ENV_FILE fehlt (siehe Kopf dieses Skripts)." >&2; exit 2; }
chmod 600 "$ENV_FILE"
for key in VAST_API_KEY VAST_APP_URL DEADMAN_SCRAPE_TOKEN; do
  grep -qE "^${key}=.+" "$ENV_FILE" || { echo "FEHLER: ${key} fehlt in $ENV_FILE." >&2; exit 2; }
done

install -d "$UNIT_DIR"
sed "s|@REPO@|$REPO|g" "$HERE/systemd/$NAME.service" > "$UNIT_DIR/$NAME.service"
install -m 0644 "$HERE/systemd/$NAME.timer" "$UNIT_DIR/$NAME.timer"
chmod 0644 "$UNIT_DIR/$NAME.service"

if [[ "${DEADMAN_SKIP_SYSTEMD:-0}" != 1 ]]; then
  systemctl daemon-reload
  systemctl enable --now "$NAME.timer"
  systemctl start "$NAME.service"      # erster Lauf sofort: falsche Zugangsdaten fallen hier auf
fi
echo "Toten-Mann-Schalter installiert. Prüfen: systemctl list-timers $NAME.timer; journalctl -u $NAME -n 20"
