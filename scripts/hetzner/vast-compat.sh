#!/usr/bin/env bash
# Gemeinsamer Kompatibilitaets-Einstieg: alle GPU-Operationen laufen ueber den
# aktiven Vast-Provider. Aufruf: vast-compat.sh <fleet-start.py|fleet-teardown.py> [args]
# --dry-run = ohne Kosten (kein --yes); --yes wird sonst automatisch gesetzt.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"
if [[ -f .env.deploy ]]; then set -a; source .env.deploy; set +a; fi
target="$1"; shift
case "$target" in
  fleet-start.py|fleet-teardown.py) ;;
  *) echo "vast-compat.sh: unbekanntes Ziel $target" >&2; exit 2 ;;
esac
args=()
paid=1
for arg in "$@"; do
  case "$arg" in
    --dry-run) paid=0 ;;
    --yes) ;;
    *) args+=("$arg") ;;
  esac
done
if [[ "$paid" == 1 ]]; then args+=(--yes); fi
exec python3 "$REPO_ROOT/scripts/$target" "${args[@]}"
