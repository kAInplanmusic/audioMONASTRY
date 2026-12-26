#!/usr/bin/env bash
# Installiert den Vast-Lifecycle-Worker (scripts/vast-lifecycle-worker.py) als Dienst.
#
# Auf einem eigenen Knoten ausführen: nicht app-1, sfu-1, media-1, edge-1 und nicht der
# Rechner des Toten-Mann-Schalters. Bei Hetzner OHNE das Label app=audiomonastry, sonst
# löscht ihn der reguläre Flottenabbau mit.
#
#   sudo install -d -m 700 /etc/audiomonastry-lifecycle
#   sudo nano /etc/audiomonastry-lifecycle/worker.env    # Werte: Portal-Rolle `lifecycle`, siehe docs/OPS_RUNBOOK.md
#   sudo bash scripts/hetzner/install-vast-lifecycle-worker.sh            # Trockenlauf: entscheidet nur
#   sudo bash scripts/hetzner/install-vast-lifecycle-worker.sh --apply    # mietet, stoppt und löscht wirklich (kostet Geld)
#
# Ein erneuter Aufruf ohne --apply schaltet auf Trockenlauf zurück.
# Exit: 0 installiert, 2 Einrichtung unvollständig (Meldungen im Klartext), 3 falscher Rechner.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
ENV_FILE="${LIFECYCLE_ENV_FILE:-/etc/audiomonastry-lifecycle/worker.env}"
UNIT_DIR="${LIFECYCLE_UNIT_DIR:-/etc/systemd/system}"
APP_DIR="${LIFECYCLE_APP_DIR:-/opt/audiomonastry}"
NAME=audiomonastry-vast-lifecycle
APPLY=""
case "${1:-}" in
  "") ;;
  --apply) APPLY=" --apply" ;;
  *) echo "Unbekannte Option: $1" >&2; exit 2 ;;
esac

if [[ -d "$APP_DIR" || -e "$UNIT_DIR/audiomonastry-idle-shutdown.timer" || -e "$UNIT_DIR/audiomonastry-vast-deadman.timer" ]]; then
  echo "FEHLER: Flotten-Knoten oder Rechner des Toten-Mann-Schalters. Der Worker braucht einen eigenen Knoten." >&2
  exit 3
fi
[[ -f "$ENV_FILE" ]] || { echo "FEHLER: $ENV_FILE fehlt (siehe Kopf dieses Skripts)." >&2; exit 2; }
chmod 600 "$ENV_FILE"
command -v openssl >/dev/null || { echo "FEHLER: openssl fehlt (Pod-Zertifikate)." >&2; exit 2; }

if [[ "${LIFECYCLE_SKIP_SYSTEMD:-0}" != 1 ]]; then
  # Gleiche Umgebung wie der Dienst; prüft Pflichtwerte, GHCR-Zugang, Guthaben und App, mietet nichts.
  systemd-run --quiet --wait --pipe --property=EnvironmentFile="$ENV_FILE" \
    /usr/bin/python3 "$REPO/scripts/vast-lifecycle-worker.py" --check || exit 2
fi

install -d "$UNIT_DIR"
sed -e "s|@REPO@|$REPO|g" -e "s|@APPLY@|$APPLY|g" "$HERE/systemd/$NAME.service" > "$UNIT_DIR/$NAME.service"
chmod 0644 "$UNIT_DIR/$NAME.service"

if [[ "${LIFECYCLE_SKIP_SYSTEMD:-0}" != 1 ]]; then
  systemctl daemon-reload
  systemctl enable "$NAME.service"
  systemctl restart "$NAME.service"
fi
echo "Lifecycle-Worker installiert ($([[ -n "$APPLY" ]] && echo 'mietet und löscht wirklich' || echo 'Trockenlauf')). Prüfen: journalctl -u $NAME -n 20"
