/**
 * AUDIT-2026-12-02 · Redis-Lock-Fenster (GET -> DEL / release -> acquire)
 * =====================================================================
 * Bietet der Redis-Client `eval`, muessen Freigabe und Halterwechsel als EIN
 * Lua-Schritt laufen (Compare-and-Delete / Compare-and-Set). Dieser Test prueft
 * den Vertrag gegen ein Double, das genau die Skript-Semantik nachbildet, und
 * dass Uebergabe/Neuvergabe nicht mehr ueber release -> acquire gehen.
 *
 * Gegen einen echten redis-server 7 lokal nachgeprueft (2026-12-02):
 * fremde Freigabe false, Uebergabe A->B ok, ensureLockHolder ersetzt einen
 * abwesenden Halter atomar, Freigabe eines freien Locks true.
 */
import { describe, expect, it } from 'vitest';
import {
  LUA_RELEASE_IF_OWNER,
  LUA_REPLACE_OWNER,
  createRedisPluginLockStore,
  ensureLockHolderInStore,
  transferPluginLockInStore,
  type LockRedisClient,
} from '../server/lockStore';

interface Entry { value: string; expiresAt: number }

/** Minimaler Redis mit `eval` fuer die beiden Skripte (Semantik wie Lua oben). */
function evalRedis(clock: () => number) {
  const data = new Map<string, Entry>();
  const calls: string[] = [];
  const live = (key: string) => {
    const e = data.get(key);
    if (!e) return null;
    if (e.expiresAt <= clock()) { data.delete(key); return null; }
    return e;
  };
  const client: LockRedisClient = {
    get: (key) => live(key)?.value ?? null,
    set: (key, value, opts = {}) => {
      calls.push('set');
      const exists = live(key) !== null;
      if (opts.NX && exists) return null;
      if (opts.XX && !exists) return null;
      data.set(key, { value, expiresAt: clock() + (opts.PX ?? 1e9) });
      return 'OK';
    },
    del: (...keys) => { calls.push('del'); let n = 0; for (const k of keys) if (data.delete(k)) n++; return n; },
    keys: (pattern) => [...data.keys()].filter((k) => k.startsWith(pattern.replace(/\*$/, ''))),
    eval: (script, { keys, arguments: args }) => {
      const key = keys[0];
      const e = live(key);
      const rec = e ? JSON.parse(e.value) : null;
      if (script === LUA_RELEASE_IF_OWNER) {
        calls.push('eval:release');
        if (!rec || Number(rec.leaseUntil) <= Number(args[1])) return 1;
        if (rec.ownerId !== args[0]) return 0;
        data.delete(key);
        return 1;
      }
      if (script === LUA_REPLACE_OWNER) {
        calls.push('eval:replace');
        if (!rec || rec.ownerId !== args[0] || Number(rec.leaseUntil) <= Number(args[3])) return 0;
        data.set(key, { value: args[1], expiresAt: clock() + Number(args[2]) });
        return 1;
      }
      throw new Error('unbekanntes Skript');
    },
  };
  return { client, calls };
}

describe('Redis-Lock-Store mit EVAL: atomare Freigabe und Uebergabe', () => {
  const now = 1_000_000;
  const clock = () => now;

  it('release laeuft als ein Lua-Schritt und loescht nur den eigenen Lock', async () => {
    const { client, calls } = evalRedis(clock);
    const store = createRedisPluginLockStore(client);
    expect((await store.acquire('mixer', 'A', 5000, now)).ok).toBe(true);
    calls.length = 0;
    expect(await store.release('mixer', 'B', now)).toBe(false);
    expect((await store.get('mixer', now))?.ownerId).toBe('A');
    expect(await store.release('mixer', 'A', now)).toBe(true);
    expect(await store.get('mixer', now)).toBeNull();
    expect(calls).toEqual(['eval:release', 'eval:release']);
  });

  it('transfer nutzt den atomaren Halterwechsel statt release -> acquire', async () => {
    const { client, calls } = evalRedis(clock);
    const store = createRedisPluginLockStore(client);
    await store.acquire('mixer', 'A', 5000, now);
    calls.length = 0;
    expect(await transferPluginLockInStore(store, 'mixer', 'A', 'B', 5000, now)).toEqual({ ok: true, lockedBy: 'B' });
    expect((await store.get('mixer', now))?.ownerId).toBe('B');
    expect(calls).toEqual(['eval:replace']);
  });

  it('ensureLockHolder ersetzt einen abwesenden Halter atomar und klaut keinen fremden Lock', async () => {
    const { client, calls } = evalRedis(clock);
    const store = createRedisPluginLockStore(client);
    await store.acquire('mixer', 'gone', 5000, now);
    calls.length = 0;
    expect(await ensureLockHolderInStore(store, 'mixer', ['C', 'D'], 5000, now)).toBe('C');
    expect(calls).toEqual(['eval:replace']);
    // Haelt inzwischen ein anwesendes Mitglied den Lock, aendert sich nichts.
    expect(await ensureLockHolderInStore(store, 'mixer', ['D', 'C'], 5000, now)).toBeNull();
    expect((await store.get('mixer', now))?.ownerId).toBe('C');
  });

  it('replaceOwner scheitert, wenn der erwartete Halter den Lock nicht (mehr) haelt', async () => {
    const { client } = evalRedis(clock);
    const store = createRedisPluginLockStore(client);
    await store.acquire('mixer', 'A', 5000, now);
    expect(await store.replaceOwner('mixer', 'X', 'B', 5000, now)).toBe(false);
    expect((await store.get('mixer', now))?.ownerId).toBe('A');
    expect(await store.replaceOwner('eq', 'A', 'B', 5000, now)).toBe(false);
  });
});
