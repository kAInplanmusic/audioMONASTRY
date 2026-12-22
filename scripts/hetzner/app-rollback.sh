#!/usr/bin/env bash
# Läuft auf app-1 (production-deploy, mode=app-rollback): tauscht das laufende App-Image gegen
# audiomonastry:hetzner-rollback. Ein zweiter Aufruf tauscht zurück. Volumes und Secrets bleiben unberührt.
set -euo pipefail
IMAGE=audiomonastry:hetzner
cd "${APP_DIR:-/opt/audiomonastry}"
docker image inspect "$IMAGE-rollback" >/dev/null 2>&1 || { echo "kein Rollback-Image vorhanden"; exit 1; }
docker image tag "$IMAGE" "$IMAGE-swap"
docker image tag "$IMAGE-rollback" "$IMAGE"
docker image tag "$IMAGE-swap" "$IMAGE-rollback"
docker image rm "$IMAGE-swap" >/dev/null
# .env überschreibt den Stempel im Image; ohne Abgleich meldete /api/health den falschen Commit.
COMMIT=$(docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$IMAGE" | sed -n 's/^AUDIOMONASTRY_COMMIT=//p' | tail -1)
umask 077
{ grep -v '^AUDIOMONASTRY_COMMIT=' .env || true; echo "AUDIOMONASTRY_COMMIT=${COMMIT:-unknown}"; } > .env.tmp
mv .env.tmp .env
OVL=()
if [ -f docker-compose.media.yml ] && [ -n "$(ls -A media 2>/dev/null)" ]; then OVL=(-f docker-compose.media.yml); fi
COMPOSE_PROJECT_NAME=audiomonastry docker compose -f docker-compose.hetzner.yml "${OVL[@]}" \
  up -d --no-build --no-deps --force-recreate audiomonastry >&2
echo "ROLLBACK_COMMIT=${COMMIT:-unknown}"
