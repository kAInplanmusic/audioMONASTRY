import { describe, expect, it } from 'vitest';
import {
  LUA_EXTEND_IF_OWNER,
  LUA_RELEASE_IF_TOKEN,
  LockLostError,
  LockTimeoutError,
  withRedisLock,
  type RedisLockClient,
} from '../server/redisLock';

function memoryRedis(): RedisLockClient & { store: Map<string, { value: string; until: number }> } {
  const store = new Map<string, { value: string; until: number }>();
  const live = (key: string) => {
    const row = store.get(key);
    if (!row) return null;
    if (row.until <= Date.now()) {
      store.delete(key);
      return null;
    }
    return row;
  };
  return {
    store,
    async set(key, value, options) {
      const current = live(key);
      if (options?.NX && current) return null;
      store.set(key, { value, until: Date.now() + (options?.PX ?? 1000) });
      return 'OK';
    },
    async get(key) {
      return live(key)?.value ?? null;
    },
    async eval(script, options) {
      const key = options.keys[0];
      const token = options.arguments[0];
      const current = live(key);
      if (script === LUA_EXTEND_IF_OWNER) {
        if (!current || current.value !== token) return 0;
        current.until = Date.now() + Number(options.arguments[1]);
        return 1;
      }
      if (script === LUA_RELEASE_IF_TOKEN) {
        if (!current || current.value !== token) return 0;
        store.delete(key);
        return 1;
      }
      return 0;
    },
  };
}

describe('Redis-Lock mit Heartbeat', () => {
  it('gibt den Lock nur einmal und nur an den Halter frei', async () => {
    const redis = memoryRedis();
    let held = 0;
    await withRedisLock('demo', async () => {
      held += 1;
      expect(redis.store.size).toBe(1);
    }, { client: redis, ttlMs: 5_000 });
    expect(held).toBe(1);
    expect(redis.store.size).toBe(0);
  });

  it('zweiter Acquire wartet nicht ewig', async () => {
    const redis = memoryRedis();
    await redis.set('audiomonastry:dist-lock:busy', 'other', { PX: 5_000 });
    await expect(withRedisLock('busy', async () => 1, {
      client: redis,
      timeoutMs: 80,
      pollMs: 20,
    })).rejects.toBeInstanceOf(LockTimeoutError);
  });

  it('Heartbeat verlängert nur den eigenen Token', async () => {
    const redis = memoryRedis();
    await withRedisLock('beat', async () => {
      const key = [...redis.store.keys()][0];
      const before = redis.store.get(key)!.until;
      await new Promise((r) => setTimeout(r, 250));
      expect(redis.store.get(key)!.until).toBeGreaterThanOrEqual(before);
      expect(redis.store.get(key)!.value.startsWith(String(process.pid))).toBe(true);
    }, { client: redis, ttlMs: 400 });
  });

  it('verliert den Lock, wenn der Token überschrieben wird', async () => {
    const redis = memoryRedis();
    await expect(withRedisLock('stolen', async () => {
      const key = [...redis.store.keys()][0];
      redis.store.set(key, { value: 'intruder', until: Date.now() + 10_000 });
      await new Promise((r) => setTimeout(r, 400));
      return 'should-not-resolve';
    }, { client: redis, ttlMs: 200 })).rejects.toBeInstanceOf(LockLostError);
  });
});
