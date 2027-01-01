# Redis-Limitationen und Failover-Status

## Aktueller Stand (2027-01-01)

### Implementierte Features
- ✅ **Redis Sentinel Master-Auflösung** (`server/redisSentinel.ts`)
  - `parseSentinelHosts()` - Host:Port-Parsing mit Default-Port 26379
  - `sentinelConfigFromEnv()` - Liest `REDIS_SENTINEL_HOSTS`, `REDIS_SENTINEL_MASTER`, `REDIS_PASSWORD`
  - `resolveMaster()` - Fragt Sentinels sequenziell ab (`SENTINEL get-master-addr-by-name`)
  - `resolveRedisUrl()` - Sentinel hat Vorrang vor `REDIS_URL`
  - `createReconnectableClient()` - Re-Connect mit Master-Neuauflösung bei Failover
  - Cooldown (Default 5s) zwischen Re-Resolve-Versuchen

- ✅ **Lock Store mit Memory-Fallback** (`server/lockStore.ts`)
  - `withMemoryFallback()` - Schaltet bei erstem Redis-Fehler sichtbar auf Memory um
  - `recover` Callback für Self-Heal (Sentinel Re-Connect)
  - Proaktiver Self-Heal-Timer (`selfHealIntervalMs`, Default 30s)
  - Split-Brain-Erkennung via `onSplitBrain` Callback
  - Permanentes Degraded ohne `recover` (kein Flackern)

- ✅ **Socket Adapter mit Adapter-Tausch** (`server/socketAdapter.ts`)
  - Bei Pub/Sub-Client-Error: 5s Cooldown → Master neu auflösen
  - Neuer Pub/Sub-Client + Adapter → `io.adapter(next)`
  - Alte Clients/Adapter sauber schließen
  - `close()` Flag verhindert weitere Reconnects

### Bekannte Limitationen

| Bereich | Limitation | Status | Workaround |
|---------|-----------|--------|------------|
| **Sentinel Failover** | Kein automatischer Failover-Test in CI | Offen | Manueller Test erforderlich |
| **Redis Cluster** | Nicht unterstützt (nur Sentinel) | Geplant | — |
| **Fencing Tokens** | Keine Generation/Fencing für Lock-Ops | P3-Task | Lua-Skripte für CAS |
| **Network Partition** | Split-Brain-Erkennung nur passiv (beim Read) | Implementiert | `onSplitBrain` Callback |
| **Reconnect Storm** | Cooldown verhindert Storm, aber keine Exponential-Backoff | Geplant | Feste 5s-Cooldown |
| **Master-Staleness** | Kein Quorum/Role-Check nach Connect | Offen | Kurzzeitig alter Master könnte Writes annehmen |

### Offene Tests / Validierung

- [ ] **Failover-Test**: Sentinel-Failover unter Last (simulierter Master-Crash)
- [ ] **Network Partition Test**: Zwei Instanzen, getrennte Redis-Sicht
- [ ] **Reconnect-Latenz**: Messung der Downtime bei Failover
- [ ] **Lock-Konsistenz**: Verifikation dass keine Locks verloren gehen bei Failover

### Konfiguration

```bash
# Sentinel (Vorrang vor REDIS_URL)
REDIS_SENTINEL_HOSTS=sentinel-1:26379,sentinel-2:26379,sentinel-3:26379
REDIS_SENTINEL_MASTER=mymaster
REDIS_PASSWORD=              # optional

# Fallback, wenn kein Sentinel gesetzt ist
REDIS_URL=redis://redis:6379
```

### Monitoring / Observability

- `/api/ops/lock-store` → `describeLockBackend()` liefert `memory` | `redis` | `redis-degraded`
- Log-Zeilen:
  - `[locks] Redis wieder erreichbar – Plugin-Locks gelten wieder instanzübergreifend.`
  - `[locks] <operation> im Redis-Lock-Store fehlgeschlagen – Fallback auf den Prozess-Speicher.`
  - `[redis] Re-Connect: verbunden mit <url> (sentinel:<master>)`
  - `[signaling] Redis-Adapter neu verbunden (<url>)`

### Geplante Verbesserungen (P3)

1. **Fencing Tokens / Generation** für Lock-Operationen (L-3)
2. **Redis Cluster Support** (neben Sentinel)
3. **Exponential Backoff** bei Reconnect
4. **Quorum/Role-Check** nach Reconnect
5. **Automatisierter Failover-Test** in CI/CD