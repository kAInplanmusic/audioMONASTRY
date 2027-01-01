#!/usr/bin/env bash
# Startet den Sentinel-Stack, prüft das Quorum und einen Failover.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
COMPOSE=(docker compose -f docker-compose.sentinel.yml)
cleanup() { "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

echo "=== Sentinel-Stack starten ==="
"${COMPOSE[@]}" up -d
for i in $(seq 1 30); do
  unhealthy=$("${COMPOSE[@]}" ps --format '{{.Health}}' | grep -c -v healthy || true)
  if [ "$unhealthy" = "0" ]; then break; fi
  sleep 2
done
"${COMPOSE[@]}" ps

echo "=== Quorum: Sentinels müssen denselben Master nennen ==="
declare -A votes
for s in 1 2 3; do
  addr=$(docker exec "audiomonastry-sentinel-$s" redis-cli -p 26379 SENTINEL get-master-addr-by-name mymaster | tr '\n' ' ')
  echo "sentinel-$s: $addr"
  votes["$addr"]=$(( ${votes["$addr"]:-0} + 1 ))
done
best=0
for n in "${votes[@]}"; do [ "$n" -gt "$best" ] && best=$n; done
echo "Mehrheit: $best/3"
test "$best" -ge 2

echo "=== Failover: Master stoppen ==="
"${COMPOSE[@]}" stop redis-master
new=""
for i in $(seq 1 40); do
  addr=$(docker exec audiomonastry-sentinel-1 redis-cli -p 26379 SENTINEL get-master-addr-by-name mymaster | tr '\n' ' ' || true)
  echo "versuch $i: $addr"
  case "$addr" in
    *redis-replica*) new="$addr"; break ;;
  esac
  sleep 2
done
test -n "$new"
echo "neuer Master: $new"
echo "Sentinel-Smoke ok"
