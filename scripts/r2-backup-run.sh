#!/usr/bin/env bash
# Startet scripts/r2-backup.mjs auch auf Knoten ohne Node.
# =============================================================================
# Reihenfolge:
#   1. Host-node mit @aws-sdk/client-s3 -> direkt.
#   2. sonst das App-Image (R2_BACKUP_IMAGE, Standard audiomonastry:hetzner)
#      per Docker: dort liegen node und node_modules bereits. Das Skript selbst
#      wird read-only eingebunden (das Laufzeit-Image enthaelt scripts/ nicht).
# Zugangsdaten gehen nur als Variablennamen (-e NAME) in den Container, nie als
# Werte auf der Kommandozeile. Nur BACKUP_S3_*/HOS_S3_*/CFS3_*/CFR2_*.
#
#   bash scripts/r2-backup-run.sh list [prefix]
#   bash scripts/r2-backup-run.sh upload <datei> [remote-key]
#   bash scripts/r2-backup-run.sh restore <remote-key> <ziel>
#   bash scripts/r2-backup-run.sh --check   # nur pruefen, welcher Weg geht
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="${R2_BACKUP_IMAGE:-audiomonastry:hetzner}"

host_node_ok() {
  command -v node >/dev/null 2>&1 && node -e "require.resolve('@aws-sdk/client-s3')" >/dev/null 2>&1
}

docker_ok() {
  command -v docker >/dev/null 2>&1 && docker image inspect "$IMAGE" >/dev/null 2>&1
}

if [[ "${1:-}" == "--check" ]]; then
  if host_node_ok; then echo "host-node"; exit 0; fi
  if docker_ok; then echo "docker:$IMAGE"; exit 0; fi
  echo "[r2-backup] weder node mit @aws-sdk/client-s3 noch Docker-Image $IMAGE verfuegbar" >&2
  exit 127
fi

if host_node_ok; then
  exec node scripts/r2-backup.mjs "$@"
fi

if ! docker_ok; then
  echo "[r2-backup] weder node mit @aws-sdk/client-s3 noch Docker-Image $IMAGE verfuegbar" >&2
  exit 127
fi

mounts=(-v "$PWD/scripts/r2-backup.mjs:/app/scripts/r2-backup.mjs:ro")
case "${1:-}" in
  upload)
    [[ $# -ge 2 ]] || { echo "[r2-backup] upload braucht <datei>" >&2; exit 2; }
    file="$(realpath "$2")"
    mounts+=(-v "$(dirname "$file"):$(dirname "$file"):ro")
    set -- upload "$file" "${@:3}"
    ;;
  restore)
    [[ $# -ge 3 ]] || { echo "[r2-backup] restore braucht <remote-key> <ziel>" >&2; exit 2; }
    target="$(realpath -m "$3")"
    mkdir -p "$(dirname "$target")"
    mounts+=(-v "$(dirname "$target"):$(dirname "$target")")
    set -- restore "$2" "$target" "${@:4}"
    ;;
esac

envs=()
while IFS= read -r name; do
  envs+=(-e "$name")
done < <(compgen -e | grep -E '^(BACKUP_S3_|HOS_S3_|CFS3_|CFR2_)' || true)

exec docker run --rm --user "$(id -u):$(id -g)" -w /app "${envs[@]}" "${mounts[@]}" \
  "$IMAGE" node scripts/r2-backup.mjs "$@"
