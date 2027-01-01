#!/usr/bin/env bash
# Prüft alle Compose-Dateien und Overlay-Paare, bevor sie erst auf dem Server brechen (PROD-P0-004).
# Läuft auf einer Kopie mit leerer .env: Werte braucht die Prüfung nicht, eine echte .env bleibt unberührt.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
git ls-files -z | grep -zE '(^|/)docker-compose[^/]*\.yml$' | xargs -0 cp --parents -t "$WORK"
cd "$WORK"
: > .env
: > deploy/layouts/2-4-instance/.env
export SFU_ANNOUNCED_IP=127.0.0.1
FAILED=0
validate() {
  if docker compose "$@" config --quiet; then echo "ok      $*"; else echo "FEHLER  $*"; FAILED=1; fi
}
H="docker-compose.hetzner.yml"; L="deploy/layouts/2-4-instance"
validate -f docker-compose.yml
validate -f docker-compose.sentinel.yml
validate -f $H -f docker-compose.sentinel.yml
validate -f $H
validate -f docker-compose.ai.yml
validate -f docker-compose.monitoring.yml
validate -f docker-compose.turn.yml
validate -f $H -f docker-compose.sfu.yml
validate -f $H -f docker-compose.sfu.yml -f docker-compose.turn.yml
validate -f $H -f docker-compose.media.yml
validate -f $H -f docker-compose.monitoring.yml
validate -f $H -f docker-compose.fleet-test.yml --profile fleet
validate -f docker-compose.monitoring.yml -f docker-compose.monitoring.proof.yml
validate -f $L/docker-compose.2instance.yml
validate -f $L/docker-compose.3instance.yml
validate -f $L/docker-compose.4instance.yml
validate -f $H -f $L/docker-compose.overrides.app.yml
validate -f $H -f $L/docker-compose.overrides.sfu.yml
exit $FAILED
