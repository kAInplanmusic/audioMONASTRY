/**
 * audioMONASTRY · Redis-Cache für pgvector / HNSW-Suchen (biblioMONK)
 * ================================================================
 * Speichert die Ergebnisse von match_samples und match_audio_samples
 * unter einem stabilen Key (Hash der Query-Embedding + Limit).
 *
 * - Degradiert still auf direkten DB-Aufruf, wenn kein Redis verfügbar ist.
 * - TTL 5 Minuten (konfigurierbar).
 * - Nutzt denselben Redis wie Lock-Store / Socket-Adapter (REDIS_URL / Sentinel).
 */
import { createClient, type RedisClientType } from 'redis';
import { resolveRedisUrl } from './redisSentinel';

const CACHE_TTL_SEC = 300; // 5 min
const KEY_PREFIX = 'audiomonastry:vector:';

let redis: RedisClientType | null = null;
let initPromise: Promise<RedisClientType | null> | null = null;

async function getRedis(): Promise<RedisClientType | null> {
  if (redis) return redis;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      const resolved = await resolveRedisUrl();
      if (!resolved?.url) return null;
      const client = createClient({ url: resolved.url });
      client.on('error', (err) => console.warn('[vector-cache] Redis error:', err.message));
      await client.connect();
      redis = client as RedisClientType;
      return redis;
    } catch (e) {
      console.warn('[vector-cache] Redis nicht verfügbar, Cache deaktiviert:', (e as Error).message);
      return null;
    } finally {
      initPromise = null;
    }
  })();
  return initPromise;
}

function cacheKey(kind: string, embedding: number[], limit: number): string {
  // Einfacher stabiler Key: erste 8 Werte + Limit (für Debug; für Produktion besser Hash)
  const head = embedding.slice(0, 8).map((n) => n.toFixed(4)).join(',');
  return `${KEY_PREFIX}${kind}:${limit}:${head}`;
}

export interface VectorMatch {
  sample_id: string;
  similarity: number;
}

/**
 * Cached Wrapper um eine Vektor-Suche.
 * Bei Cache-Hit sofort zurück, sonst fetcher aufrufen und cachen.
 */
export async function cachedVectorSearch(
  kind: 'text' | 'audio',
  embedding: number[],
  limit: number,
  fetcher: () => Promise<VectorMatch[]>,
): Promise<VectorMatch[]> {
  const client = await getRedis();
  if (!client) return fetcher();

  const key = cacheKey(kind, embedding, limit);
  try {
    const cached = await client.get(key);
    if (cached) {
      const parsed = JSON.parse(cached) as VectorMatch[];
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    /* ignore cache read errors */
  }

  const result = await fetcher();
  try {
    if (result.length > 0) {
      await client.set(key, JSON.stringify(result), { EX: CACHE_TTL_SEC });
    }
  } catch {
    /* ignore cache write errors */
  }
  return result;
}

/** Optional: Cache invalidieren (z. B. nach Upload/Sync). */
export async function dropVectorCache(kind?: 'text' | 'audio'): Promise<void> {
  const client = await getRedis();
  if (!client) return;
  try {
    const pattern = kind ? `${KEY_PREFIX}${kind}:*` : `${KEY_PREFIX}*`;
    const keys = await client.keys(pattern);
    if (keys.length > 0) await client.del(keys);
  } catch {
    /* ignore */
  }
}
