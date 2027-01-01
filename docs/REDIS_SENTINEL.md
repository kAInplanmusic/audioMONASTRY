# Redis Sentinel – audioMONASTRY

## Start (lokal / Dev)

```bash
docker compose -f docker-compose.yml -f docker-compose.redis-sentinel.yml up -d
```

Nur Redis-Stack:

```bash
docker compose -f docker-compose.redis-sentinel.yml up -d
```

## App-Konfiguration

Im `audiomonastry`-Service oder in der Umgebung setzen:

```bash
REDIS_SENTINEL_HOSTS=sentinel-1:26379,sentinel-2:26379,sentinel-3:26379
REDIS_SENTINEL_MASTER=mymaster
# optional
# REDIS_PASSWORD=...
# REDIS_SENTINEL_PASSWORD=...
```

Die App (`redisSentinel.ts`) löst den aktuellen Master über die Sentinels auf und nutzt ihn für:

- Lock-Store
- Socket.io Adapter
- Vector-Cache (biblioMONK / pgvector)

## Prüfen

```bash
docker compose -f docker-compose.redis-sentinel.yml exec sentinel-1 redis-cli -p 26379 sentinel master mymaster
```

Erwartet: `num-slaves:2`, `num-other-sentinels:2`.

## Failover-Test (manuell)

1. Master stoppen: `docker stop redis-master`
2. Logs der Sentinels beobachten – ein Replica wird zum neuen Master.
3. App sollte automatisch auf den neuen Master wechseln (via `+switch-master` und Re-Resolve).

## Dateien

- `docker-compose.redis-sentinel.yml`
- `docker/redis-sentinel/master/redis.conf`
- `docker/redis-sentinel/replica/redis.conf`
- `docker/redis-sentinel/sentinel/sentinel.conf`
- Implementierung: `server/redisSentinel.ts`
