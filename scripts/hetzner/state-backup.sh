#!/usr/bin/env bash
# Arbeitsstand von app-1 sichern und zuruecksichern: Session (Redis) und hochgeladene Dateien.
#
# GEMESSEN 2026-12-22: Die Tagessicherung (scripts/backup.sh) enthaelt nur App-Dateien. Session und Uploads
# liegen in Docker-Volumes und waeren mit dem Server verloren gewesen.
#
#   state-backup.sh save              sichern, in R2 ablegen, zurueckladen und vergleichen
#   state-backup.sh restore [key]     Stand einspielen (Default: neuester); die App wird dafuer kurz gestoppt
#                                     STATE_BEFORE=<JJJJMMTTTHHMMSSZ>: nur Staende von davor. fleet-up setzt hier die
#                                     Geburtszeit des Servers: die Tagessicherung laeuft beim Einrichten sofort und
#                                     legte am 2026-12-23 den leeren Server als neuesten Stand ab.
#
# Nicht gesichert: Schluessel mit Ablaufzeit (Locks) - ein alter Halter darf nach dem Einspielen nichts sperren.
set -euo pipefail
cd "$(dirname "$0")/../.."

APP="${APP_CONTAINER:-audiomonastry}"
REDIS="${REDIS_CONTAINER:-audiomonastry-redis}"
PREFIX="${STATE_PREFIX:-backups/state/}"
UPLOADS=/app/data/uploads
redis() { docker exec -i "$REDIS" redis-cli --raw "$@"; }
storage() { bash scripts/r2-backup-run.sh "$@"; }

if [[ -f .env ]]; then set -a; . ./.env; set +a; fi
umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

save() {
  mkdir -p "$WORK/state/keys" "$WORK/check" "$WORK/state/uploads"
  local key n=0 archive remote
  while IFS= read -r key; do
    [[ -n "$key" && "$(redis TTL "$key")" == "-1" ]] || continue
    if [[ "$(redis TYPE "$key")" != "string" ]]; then
      echo "[state] FEHLER: $key ist kein Textwert und waere nicht gesichert." >&2; return 1
    fi
    n=$((n + 1))
    printf '%s' "$key" > "$WORK/state/keys/$n.name"
    redis GET "$key" | head -c -1 > "$WORK/state/keys/$n.value"
    [[ -s "$WORK/state/keys/$n.value" ]] || { echo "[state] FEHLER: $key war beim Lesen leer." >&2; return 1; }
  done < <(redis --scan --pattern 'audiomonastry:*' | sort)
  docker cp "$APP:$UPLOADS/." "$WORK/state/uploads"
  archive="$WORK/state_$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  tar -czf "$archive" -C "$WORK" state
  remote="$PREFIX$(basename "$archive")"
  storage upload "$archive" "$remote"
  storage restore "$remote" "$WORK/check/copy.tar.gz" >/dev/null
  cmp "$archive" "$WORK/check/copy.tar.gz"
  echo "[state] gesichert und geprueft: $remote ($n Session-Eintraege, $(find "$WORK/state/uploads" -type f | wc -l) Uploads)"
}

restore() {
  local remote="${1:-}" name
  if [[ -z "$remote" ]]; then
    remote="$(storage list "$PREFIX" \
      | awk -v before="state_${STATE_BEFORE:-99999999T999999Z}" '$1 ~ /state_[0-9TZ]+\.tar\.gz$/ { n = $1; sub(/.*\//, "", n); if (n < before) print $1 }' | sort | tail -1)"
    [[ -n "$remote" ]] || { echo "[state] keine Sicherung vorhanden - nichts eingespielt."; return 0; }
  fi
  storage restore "$remote" "$WORK/state.tar.gz" >/dev/null
  tar -xzf "$WORK/state.tar.gz" -C "$WORK" --no-same-owner
  # Erst stoppen: Die App schreibt beim Beenden ihren eigenen Stand und wuerde den eingespielten ueberschreiben.
  docker stop "$APP" >/dev/null
  trap 'docker start "$APP" >/dev/null; rm -rf "$WORK"' EXIT
  for name in "$WORK"/state/keys/*.name; do
    [[ -e "$name" ]] || continue
    redis -x SET "$(cat "$name")" < "${name%.name}.value" >/dev/null
  done
  # Dateien gehoeren im Container dem Nutzer node (1000).
  tar -C "$WORK/state/uploads" --owner=1000 --group=1000 -cf - . | docker cp - "$APP:$UPLOADS"
  echo "[state] eingespielt: $remote"
}

case "${1:-}" in
  save) save ;;
  restore) restore "${2:-}" ;;
  *) echo "Aufruf: $0 save | restore [key]" >&2; exit 2 ;;
esac
