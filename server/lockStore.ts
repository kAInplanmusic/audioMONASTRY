/**
 * audioMONASTRY · Plugin-Lock-Speicher (AUDIT-2026-10-30 P1-007)
 * ==============================================================
 * Die Plugin-Locks lagen bis hier ausschliesslich in der `LockManager`-Map der
 * jeweiligen `AuthoritativeSession` - also im Prozess. Zwei App-Instanzen hinter
 * dem Loadbalancer sahen damit unterschiedliche Locks: Instanz A vergab
 * `mixer` an Nutzer 1, Instanz B vergab denselben Lock parallel an Nutzer 2.
 *
 * Dieses Modul legt den Speicher hinter eine schmale Schnittstelle
 * (`PluginLockStore`): `get`/`set`/`delete`/`list` und `acquire` mit Lease-TTL.
 *
 *   * `createMemoryPluginLockStore()` - Default, delegiert an den vorhandenen
 *     `LockManager` (identische Semantik wie heute, kein Redis noetig).
 *   * `createRedisPluginLockStore(client)` - ein Redis-Schluessel je Plugin mit
 *     PX-TTL; `acquire` nutzt `SET NX PX`, damit zwei Instanzen denselben Lock
 *     nicht doppelt vergeben.
 *
 * Wichtig fuer den Betrieb: ein kaputter Redis darf den Audio-/Signaling-Betrieb
 * nicht toeten. `withMemoryFallback()` legt deshalb einen zweiten Store darunter
 * und schaltet beim ERSTEN Fehler sichtbar und dauerhaft auf den Prozess-Speicher
 * um (mit Logzeile). "Dauerhaft" ist Absicht: ein hin- und herschaltender Store
 * wuerde Locks zwischen zwei Speichern verlieren.
 *
 * Kein `redis`-Import in diesem Modul: der Client kommt als Interface herein
 * (wie `redisKeyValueStore.ts`), damit die Semantik ohne echten Redis pruefbar
 * ist.
 *
 * Atomaritaet der Redis-Implementierung (AUDIT-2026-12-02): `release` und die
 * Halteruebergabe (`replaceOwner`, genutzt von `transfer`/`ensureLockHolder`)
 * laufen als Lua-Skript (`EVAL`) - Compare-and-Delete bzw. Compare-and-Set in
 * EINEM Redis-Schritt. Vorher lagen GET und DEL/SET getrennt; in dem Fenster
 * konnte der alte Halter einen NEUEN Lock loeschen oder eine Uebergabe an einen
 * Dritten fallen (mixerMONK dann bis zum naechsten Sweep ohne Halter).
 * Bietet der Client kein `eval` (Test-Double), bleibt der bisherige
 * GET-dann-Schreiben-Pfad mit dem dokumentierten Fenster. Der Single-Instance-
 * Pfad (Memory) ist synchron und hat das Fenster nie.
 */
import { LockManager } from '../src/core/session/locking';
import { createReconnectableClient, resolveRedisUrl } from './redisSentinel';

/** Ein gehaltener Plugin-Lock mit Lease. */
export interface PluginLockRecord {
  pluginId: string;
  ownerId: string;
  /** Unix-ms, bis wann die Lease gilt. */
  leaseUntil: number;
  /** Heartbeats seit der Vergabe (Diagnose). */
  renewals: number;
}

interface LockAcquireResult {
  ok: boolean;
  /** Nur bei `ok === false`: wer den Lock haelt. */
  lockedBy?: string;
  /** Nur bei `ok === true`: der geschriebene Stand (fuer die lokale Spiegelung). */
  record?: PluginLockRecord;
}

type LockStoreKind = 'memory' | 'redis';

/**
 * Der Vertrag, den Session-Laufzeit und Signaling benutzen. Alle Methoden sind
 * async, weil die Redis-Variante ueber das Netz geht; die Memory-Variante
 * erfuellt ihn sofort.
 */
export interface PluginLockStore {
  readonly kind: LockStoreKind;
  /** true, sobald ein Redis-Store dauerhaft auf den Prozess-Speicher gefallen ist. */
  readonly degraded: boolean;
  get(pluginId: string, now?: number): Promise<PluginLockRecord | null>;
  /** Schreibt einen Stand fest (Wiederherstellung/Uebernahme), TTL aus der Lease. */
  set(record: PluginLockRecord, now?: number): Promise<void>;
  /** Bedingungsloses Entfernen (Sweep/Revalidierung). */
  delete(pluginId: string): Promise<boolean>;
  list(now?: number): Promise<PluginLockRecord[]>;
  /** Sperrt mit Lease-TTL. Gleicher Halter = Heartbeat (Lease verlaengert). */
  acquire(pluginId: string, ownerId: string, ttlMs: number, now?: number): Promise<LockAcquireResult>;
  /** Freigabe - nur der aktuelle Halter darf sie loeschen. */
  release(pluginId: string, ownerId: string, now?: number): Promise<boolean>;
  /**
   * Atomarer Halterwechsel: nur wenn `fromOwnerId` den Lock (noch) haelt, wird er
   * in einem Schritt an `toOwnerId` vergeben (frische Lease). `false`, wenn der
   * Lock frei, abgelaufen oder fremd gehalten ist.
   */
  replaceOwner(pluginId: string, fromOwnerId: string, toOwnerId: string, ttlMs: number, now?: number): Promise<boolean>;
  close(): Promise<void>;
}

export type LockStoreMode = 'memory' | 'redis' | 'redis-degraded';

/** Fuer Logs/Ops: welcher Speicher traegt die Locks gerade wirklich? */
export function describeLockBackend(store: PluginLockStore): LockStoreMode {
  if (store.kind === 'memory') return 'memory';
  return store.degraded ? 'redis-degraded' : 'redis';
}

const MIN_TTL_MS = 1;

function normalizeTtl(ttlMs: number): number {
  const ttl = Number(ttlMs);
  return Number.isFinite(ttl) && ttl > 0 ? Math.max(MIN_TTL_MS, Math.floor(ttl)) : MIN_TTL_MS;
}

/** Nur `redis://` und `rediss://` sind erlaubt (S-9: sonst stiller Fehlstart). */
export function normalizeRedisUrl(raw: unknown): string {
  const url = typeof raw === 'string' ? raw.trim() : '';
  if (!url) return '';
  return /^rediss?:\/\//i.test(url) ? url : '';
}

// ---------------------------------------------------------------------------
// Memory (Default, unveraendertes Verhalten)
// ---------------------------------------------------------------------------

/**
 * Prozess-lokaler Store. Delegiert an `LockManager` - also exakt an die Klasse,
 * die die Session heute schon benutzt. Damit ist der Single-Instance-Pfad
 * semantisch unveraendert (Heartbeat, Lease-Ablauf, keine Fremdfreigabe).
 */
export function createMemoryPluginLockStore(): PluginLockStore {
  const locks = new LockManager();

  const current = (pluginId: string, now: number): PluginLockRecord | null => {
    const found = locks.all().find((lock) => lock.objectId === pluginId);
    if (!found) return null;
    if (found.leaseUntil <= now) {
      locks.expireAll(now);
      return null;
    }
    return {
      pluginId: found.objectId,
      ownerId: found.ownerId,
      leaseUntil: found.leaseUntil,
      renewals: found.renewals,
    };
  };

  return {
    kind: 'memory',
    degraded: false,
    async get(pluginId, now = Date.now()) {
      return current(pluginId, now);
    },
    async set(record, now = Date.now()) {
      const ttl = normalizeTtl(record.leaseUntil - now);
      const existing = current(record.pluginId, now);
      if (existing && existing.ownerId !== record.ownerId) locks.release(record.pluginId, existing.ownerId, now);
      locks.acquire(record.pluginId, record.ownerId, ttl, now);
    },
    async delete(pluginId, now = Date.now()) {
      // Bedingungslos: auch eine (fast) abgelaufene Lease wird entfernt -
      // sonst waere `delete` von der Uhr des Aufrufers abhaengig.
      const existing = locks.all().find((lock) => lock.objectId === pluginId);
      if (!existing) return false;
      locks.release(existing.objectId, existing.ownerId, now);
      return true;
    },
    async list(now = Date.now()) {
      locks.expireAll(now);
      return locks.all().map((lock) => ({
        pluginId: lock.objectId,
        ownerId: lock.ownerId,
        leaseUntil: lock.leaseUntil,
        renewals: lock.renewals,
      }));
    },
    async acquire(pluginId, ownerId, ttlMs, now = Date.now()) {
      if (!pluginId || !ownerId) return { ok: false, lockedBy: current(pluginId, now)?.ownerId };
      const ttl = normalizeTtl(ttlMs);
      if (!locks.acquire(pluginId, ownerId, ttl, now)) {
        return { ok: false, lockedBy: current(pluginId, now)?.ownerId };
      }
      const record = current(pluginId, now);
      return record ? { ok: true, record } : { ok: true };
    },
    async release(pluginId, ownerId, now = Date.now()) {
      const existing = current(pluginId, now);
      if (!existing) return true; // bereits frei
      if (existing.ownerId !== ownerId) return false; // Fremdfreigabe ist ausgeschlossen
      locks.release(pluginId, ownerId, now);
      return true;
    },
    async replaceOwner(pluginId, fromOwnerId, toOwnerId, ttlMs, now = Date.now()) {
      // Synchron zwischen den beiden Aufrufen: kein await, also kein Fenster.
      const existing = current(pluginId, now);
      if (!existing || existing.ownerId !== fromOwnerId || !toOwnerId) return false;
      locks.release(pluginId, fromOwnerId, now);
      return locks.acquire(pluginId, toOwnerId, normalizeTtl(ttlMs), now);
    },
    async close() { /* nichts zu schliessen */ },
  };
}

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------

/** Der Ausschnitt der Redis-API, den der Store braucht. */
export interface LockRedisClient {
  get(key: string): Promise<unknown> | unknown;
  set(
    key: string,
    value: string,
    options?: { NX?: boolean; XX?: boolean; PX?: number },
  ): Promise<unknown> | unknown;
  del(...keys: string[]): Promise<unknown> | unknown;
  keys(pattern: string): Promise<unknown> | unknown;
  /** node-redis: `eval(script, { keys, arguments })`. Optional (Test-Doubles). */
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> | unknown;
  quit?(): Promise<unknown> | unknown;
  disconnect?(): unknown;
  ping?(): Promise<unknown> | unknown;
  on?(event: 'error', listener: (error: unknown) => void): unknown;
}

export const DEFAULT_PLUGIN_LOCK_KEY_PREFIX = 'audiomonastry:plugin-lock:';

export interface RedisLockStoreOptions {
  prefix?: string;
  log?: (message: string) => void;
}

function parseRecord(raw: unknown, fallbackPluginId: string): PluginLockRecord | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PluginLockRecord>;
    if (!parsed || typeof parsed.ownerId !== 'string' || !parsed.ownerId) return null;
    return {
      pluginId: typeof parsed.pluginId === 'string' && parsed.pluginId ? parsed.pluginId : fallbackPluginId,
      ownerId: parsed.ownerId,
      leaseUntil: Number.isFinite(parsed.leaseUntil) ? Number(parsed.leaseUntil) : 0,
      renewals: Number.isFinite(parsed.renewals) ? Number(parsed.renewals) : 0,
    };
  } catch {
    return null;
  }
}

/**
 * Compare-and-Delete: loescht nur, wenn ARGV[1] der Halter ist.
 * Rueckgabe 1 = frei/abgelaufen/geloescht, 0 = fremd gehalten.
 * ARGV[2] = now (ms) - eine laut Datensatz abgelaufene Lease gilt als frei.
 */
export const LUA_RELEASE_IF_OWNER = `
local v = redis.call('GET', KEYS[1])
if not v then return 1 end
local ok, rec = pcall(cjson.decode, v)
if not ok or type(rec) ~= 'table' or type(rec.ownerId) ~= 'string' then return 1 end
if tonumber(rec.leaseUntil or 0) <= tonumber(ARGV[2]) then return 1 end
if rec.ownerId ~= ARGV[1] then return 0 end
redis.call('DEL', KEYS[1])
return 1
`;

/**
 * Compare-and-Set: vergibt den Lock nur dann an den neuen Halter (ARGV[2] =
 * fertiger JSON-Datensatz, ARGV[3] = PX), wenn ARGV[1] ihn noch haelt und die
 * Lease (ARGV[4] = now) gilt. Rueckgabe 1 = uebergeben, 0 = nicht.
 */
export const LUA_REPLACE_OWNER = `
local v = redis.call('GET', KEYS[1])
if not v then return 0 end
local ok, rec = pcall(cjson.decode, v)
if not ok or type(rec) ~= 'table' or rec.ownerId ~= ARGV[1] then return 0 end
if tonumber(rec.leaseUntil or 0) <= tonumber(ARGV[4]) then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
return 1
`;

/**
 * Ein Redis-Schluessel je Plugin. Die TTL macht der Redis selbst (PX) - damit
 * ist eine abgelaufene Lease auch fuer andere Instanzen sofort wieder frei,
 * ohne dass jemand sweepen muss.
 */
export function createRedisPluginLockStore(client: LockRedisClient, options: RedisLockStoreOptions = {}): PluginLockStore {
  const basePrefix = options.prefix ?? DEFAULT_PLUGIN_LOCK_KEY_PREFIX;
  const prefix = basePrefix.endsWith(':') ? basePrefix : `${basePrefix}:`;
  const keyFor = (pluginId: string): string => `${prefix}${pluginId}`;
  const skip = (): void => { /* best effort beim Aufraeumen */ };

  const read = async (pluginId: string, now: number): Promise<PluginLockRecord | null> => {
    const record = parseRecord(await client.get(keyFor(pluginId)), pluginId);
    if (!record) return null;
    if (record.leaseUntil <= now) return null; // TTL ist bereits abgelaufen (Redis raeumt gleich auf)
    return record;
  };

  return {
    kind: 'redis',
    degraded: false,
    async get(pluginId, now = Date.now()) {
      return read(pluginId, now);
    },
    async set(record, now = Date.now()) {
      const ttl = normalizeTtl(record.leaseUntil - now);
      await client.set(keyFor(record.pluginId), JSON.stringify({ ...record, leaseUntil: now + ttl }), { PX: ttl });
    },
    async delete(pluginId) {
      const removed = await client.del(keyFor(pluginId));
      return Number(removed) > 0;
    },
    async list(now = Date.now()) {
      // `KEYS` statt `SCAN`: Es gibt eine Handvoll Plugin-Locks unter eigenem
      // Praefix (max. eine je Plugin), und ein Cursor-Loop waere gegen ein
      // Test-Double nicht mehr ehrlich abbildbar. Bei wachsendem Bestand ist
      // das die Stelle, an der auf SCAN umgestellt wird.
      const found = await client.keys(`${prefix}*`);
      if (!Array.isArray(found)) return [];
      const out: PluginLockRecord[] = [];
      for (const key of found) {
        if (typeof key !== 'string' || !key.startsWith(prefix)) continue;
        const pluginId = key.slice(prefix.length);
        if (!pluginId) continue;
        const record = await read(pluginId, now);
        if (record) out.push(record);
      }
      return out;
    },
    async acquire(pluginId, ownerId, ttlMs, now = Date.now()) {
      if (!pluginId || !ownerId) return { ok: false, lockedBy: (await read(pluginId, now))?.ownerId };
      const ttl = normalizeTtl(ttlMs);
      const leaseUntil = now + ttl;
      const fresh: PluginLockRecord = { pluginId, ownerId, leaseUntil, renewals: 0 };
      const key = keyFor(pluginId);

      // 1. Frei? dann atomar nehmen (SET NX PX).
      if ((await client.set(key, JSON.stringify(fresh), { NX: true, PX: ttl })) === 'OK') {
        return { ok: true, record: fresh };
      }
      const existing = parseRecord(await client.get(key), pluginId);
      if (!existing) {
        // Zwischen NX und GET abgelaufen: ein zweiter Versuch, danach aufgeben.
        const retry = await client.set(key, JSON.stringify(fresh), { NX: true, PX: ttl });
        return retry === 'OK' ? { ok: true, record: fresh } : { ok: false };
      }
      if (existing.ownerId !== ownerId) return { ok: false, lockedBy: existing.ownerId };

      // 2. Gleicher Halter = Heartbeat: Lease verlaengern (SET XX PX).
      const renewed: PluginLockRecord = { ...existing, leaseUntil, renewals: existing.renewals + 1 };
      if ((await client.set(key, JSON.stringify(renewed), { XX: true, PX: ttl })) === 'OK') {
        return { ok: true, record: renewed };
      }
      // Die Lease lief genau zwischen GET und SET ab - als Neuzugriff versuchen.
      const retry = await client.set(key, JSON.stringify(fresh), { NX: true, PX: ttl });
      return retry === 'OK' ? { ok: true, record: fresh } : { ok: false };
    },
    async release(pluginId, ownerId, now = Date.now()) {
      if (typeof client.eval === 'function') {
        // Atomar: GET + Halterpruefung + DEL in einem Redis-Schritt.
        const result = await client.eval(LUA_RELEASE_IF_OWNER, {
          keys: [keyFor(pluginId)],
          arguments: [String(ownerId), String(now)],
        });
        return Number(result) === 1;
      }
      const existing = await read(pluginId, now);
      if (!existing) return true; // bereits frei/abgelaufen
      if (existing.ownerId !== ownerId) return false; // Fremdfreigabe ist ausgeschlossen
      await client.del(keyFor(pluginId));
      return true;
    },
    async replaceOwner(pluginId, fromOwnerId, toOwnerId, ttlMs, now = Date.now()) {
      if (!pluginId || !fromOwnerId || !toOwnerId) return false;
      const ttl = normalizeTtl(ttlMs);
      const fresh: PluginLockRecord = { pluginId, ownerId: toOwnerId, leaseUntil: now + ttl, renewals: 0 };
      if (typeof client.eval === 'function') {
        const result = await client.eval(LUA_REPLACE_OWNER, {
          keys: [keyFor(pluginId)],
          arguments: [String(fromOwnerId), JSON.stringify(fresh), String(ttl), String(now)],
        });
        return Number(result) === 1;
      }
      // Ohne EVAL (Test-Double): bisheriger Pfad mit dokumentiertem Fenster.
      const existing = await read(pluginId, now);
      if (!existing || existing.ownerId !== fromOwnerId) return false;
      await client.set(keyFor(pluginId), JSON.stringify(fresh), { XX: true, PX: ttl });
      return true;
    },
    async close() {
      try {
        await client.quit?.();
      } catch {
        try { client.disconnect?.(); } catch { skip(); }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Semantik ueber dem Store (Spiegel der AuthoritativeSession-Regeln)
// ---------------------------------------------------------------------------

export interface TransferLockResult {
  ok: boolean;
  reason?: 'invalid' | 'not-owner' | 'same-owner';
  lockedBy?: string;
}

/**
 * Uebergabe des Halters - dieselben Regeln wie `AuthoritativeSession.transferLock`
 * (COLLAB-P0-004): nur der AKTUELLE Halter, kein Admin-Fallback, kein Wechsel
 * auf sich selbst, leere/Leerzeichen-IDs sind ungueltig.
 */
export async function transferPluginLockInStore(
  store: PluginLockStore,
  pluginId: string,
  fromUserId: string,
  toUserId: string,
  ttlMs: number,
  now = Date.now(),
): Promise<TransferLockResult> {
  const from = typeof fromUserId === 'string' ? fromUserId.trim() : '';
  const to = typeof toUserId === 'string' ? toUserId.trim() : '';
  const current = pluginId ? await store.get(pluginId, now) : null;
  if (!pluginId || !from || !to) return { ok: false, reason: 'invalid', lockedBy: current?.ownerId };
  if (from === to) return { ok: false, reason: 'same-owner', lockedBy: from };
  if (current?.ownerId !== from) return { ok: false, reason: 'not-owner', lockedBy: current?.ownerId };
  // AUDIT-2026-12-02: ein Schritt statt release -> acquire (kein Fenster fuer Dritte).
  if (await store.replaceOwner(pluginId, from, to, ttlMs, now)) return { ok: true, lockedBy: to };
  const after = await store.get(pluginId, now);
  return { ok: false, reason: 'not-owner', lockedBy: after?.ownerId };
}

/**
 * mixerMONK-Halter (UI2-P0-001): hat das Plugin keinen Halter oder ist der
 * Halter nicht mehr im Raum, bekommt es das am laengsten anwesende Mitglied.
 * Liefert den neuen Halter oder `null`, wenn sich nichts geaendert hat.
 */
export async function ensureLockHolderInStore(
  store: PluginLockStore,
  pluginId: string,
  memberIdsInJoinOrder: readonly string[],
  ttlMs: number,
  now = Date.now(),
): Promise<string | null> {
  const members = memberIdsInJoinOrder.map((m) => (typeof m === 'string' ? m.trim() : '')).filter(Boolean);
  const owner = await store.get(pluginId, now);
  if (owner && members.includes(owner.ownerId)) return null;
  const next = members[0];
  if (owner) {
    if (!next) {
      await store.release(pluginId, owner.ownerId, now);
      return null;
    }
    // AUDIT-2026-12-02: abwesenden Halter atomar ersetzen. Scheitert das, hat
    // inzwischen jemand anderes den Lock - dann bleibt er dort (kein Klau).
    if (await store.replaceOwner(pluginId, owner.ownerId, next, ttlMs, now)) return next;
    const after = await store.get(pluginId, now);
    if (after) return null;
  }
  if (!next) return null;
  const acquired = await store.acquire(pluginId, next, ttlMs, now);
  return acquired.ok ? next : null;
}

/** Alle Locks eines Users freigeben (Disconnect/Leave). Liefert die Plugin-IDs. */
export async function releaseUserLocksInStore(
  store: PluginLockStore,
  userId: string,
  now = Date.now(),
): Promise<string[]> {
  if (!userId) return [];
  const held = await store.list(now);
  const released: string[] = [];
  for (const lock of held) {
    if (lock.ownerId !== userId) continue;
    const ok = await store.release(lock.pluginId, userId, now);
    if (ok) released.push(lock.pluginId);
  }
  return released;
}

// ---------------------------------------------------------------------------
// Fallback: Redis darf den Betrieb nicht toeten
// ---------------------------------------------------------------------------

export interface FallbackLockStoreOptions {
  log: (message: string) => void;
  fallback?: PluginLockStore;
  /**
   * Optional: versucht den Primary wiederherzustellen (z. B. Sentinel-Re-Resolve).
   * `true` = Primary ist wieder nutzbar. Ohne diese Funktion bleibt der
   * Fallback permanent (bisheriges Verhalten).
   */
  recover?: () => Promise<boolean>;
  /** Mindestabstand zwischen Recovery-Versuchen. */
  recoverCooldownMs?: number;
}

/**
 * Legt den Prozess-Speicher unter einen (Redis-)Store. Schlaegt der obere Store
 * fehl, wird geloggt und der untere benutzt.
 *
 * Mit `recover` (Sentinel-Re-Connect): nach Cooldown wird der Primary erneut
 * versucht. Gelingt das, ist der Store wieder instanzuebergreifend.
 * Ohne `recover`: permanentes Degraded (bisheriges Verhalten, kein Flackern).
 */
export function withMemoryFallback(primary: PluginLockStore, options: FallbackLockStoreOptions): PluginLockStore {
  const fallback = options.fallback ?? createMemoryPluginLockStore();
  const recoverCooldownMs = options.recoverCooldownMs ?? 5_000;
  let degraded = false;
  let lastRecoverAttempt = 0;
  let recovering: Promise<boolean> | null = null;

  const tryRecover = async (): Promise<boolean> => {
    if (!options.recover) return false;
    const now = Date.now();
    if (now - lastRecoverAttempt < recoverCooldownMs) return false;
    lastRecoverAttempt = now;
    if (recovering) return recovering;
    recovering = options.recover().finally(() => { recovering = null; });
    const ok = await recovering;
    if (ok) {
      degraded = false;
      options.log('[locks] Redis wieder erreichbar – Plugin-Locks gelten wieder instanzuebergreifend.');
    }
    return ok;
  };

  const guard = async <T>(operation: string, primaryCall: () => Promise<T>, fallbackCall: () => Promise<T>): Promise<T> => {
    if (degraded) {
      if (await tryRecover()) {
        try { return await primaryCall(); } catch { /* weiter Fallback */ }
      }
      return fallbackCall();
    }
    try {
      return await primaryCall();
    } catch (error) {
      degraded = true;
      const reason = error instanceof Error ? error.message : String(error);
      const recoverable = typeof options.recover === 'function';
      options.log(
        `[locks] ${operation} im Redis-Lock-Store fehlgeschlagen (${reason}) – Fallback auf den Prozess-Speicher. `
        + (recoverable
          ? 'Re-Connect wird versucht; bis dahin sind Locks nicht instanzuebergreifend.'
          : 'Plugin-Locks sind ab jetzt NICHT mehr instanzuebergreifend (Grund im Log oben).'),
      );
      return fallbackCall();
    }
  };

  return {
    kind: primary.kind,
    get degraded() { return degraded; },
    get(pluginId, now) {
      return guard('get', () => primary.get(pluginId, now), () => fallback.get(pluginId, now));
    },
    set(record, now) {
      return guard('set', () => primary.set(record, now), () => fallback.set(record, now));
    },
    delete(pluginId) {
      return guard('delete', () => primary.delete(pluginId), () => fallback.delete(pluginId));
    },
    list(now) {
      return guard('list', () => primary.list(now), () => fallback.list(now));
    },
    acquire(pluginId, ownerId, ttlMs, now) {
      return guard(
        'acquire',
        () => primary.acquire(pluginId, ownerId, ttlMs, now),
        () => fallback.acquire(pluginId, ownerId, ttlMs, now),
      );
    },
    release(pluginId, ownerId, now) {
      return guard('release', () => primary.release(pluginId, ownerId, now), () => fallback.release(pluginId, ownerId, now));
    },
    replaceOwner(pluginId, fromOwnerId, toOwnerId, ttlMs, now) {
      return guard(
        'replaceOwner',
        () => primary.replaceOwner(pluginId, fromOwnerId, toOwnerId, ttlMs, now),
        () => fallback.replaceOwner(pluginId, fromOwnerId, toOwnerId, ttlMs, now),
      );
    },
    async close() {
      await primary.close().catch(() => { /* best effort */ });
      await fallback.close().catch(() => { /* best effort */ });
    },
  };
}

// ---------------------------------------------------------------------------
// Fabrik: Memory ohne REDIS_URL, Redis nur mit REDIS_URL
// ---------------------------------------------------------------------------

export interface PluginLockStoreHandle {
  store: PluginLockStore;
  /** Nur bei erfolgreichem Redis-Anschluss gesetzt (Wiederverwendung fuer Persistenz). */
  client?: LockRedisClient;
  close(): Promise<void>;
}

export interface PluginLockStoreFromEnvOptions {
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  warn?: (message: string, error?: unknown) => void;
  prefix?: string;
  /** Test-Haken: Client-Fabrik statt `redis.createClient`. */
  createClient?: (url: string) => Promise<LockRedisClient>;
}

/** Mehrere App-Instanzen ohne gemeinsamen Lock-Speicher: der Start muss abbrechen. */
export class SharedLockStoreRequiredError extends Error {
  constructor(instances: number) {
    super(`APP_INSTANCES=${instances} braucht einen erreichbaren Redis (REDIS_URL): sonst vergibt jede Instanz denselben Plugin-Lock.`);
    this.name = 'SharedLockStoreRequiredError';
  }
}

/**
 * Fail-closed bei Mehrinstanzbetrieb: mit `APP_INSTANCES` > 1 gibt es statt des
 * stillen Rückfalls auf Memory einen `SharedLockStoreRequiredError`.
 */
export async function createPluginLockStoreFromEnv(
  options: PluginLockStoreFromEnvOptions = {},
): Promise<PluginLockStoreHandle> {
  const instances = Math.floor(Number((options.env ?? process.env).APP_INSTANCES ?? 1));
  const handle = await openPluginLockStore(options);
  if (instances > 1 && handle.store.kind !== 'redis') {
    await handle.close();
    throw new SharedLockStoreRequiredError(instances);
  }
  return handle;
}

/**
 * Default (kein `REDIS_URL`): reiner Memory-Store - der Betrieb ist exakt wie
 * vor diesem Ticket, inklusive der Session als autoritativem Lock-Halter.
 *
 * Mit `REDIS_URL`: Redis-Store ueber EINER Verbindung, die auch die
 * Session-Persistenz mitbenutzt. Schlaegt Verbindung/Ping fehl, gibt es eine
 * Warnzeile und Memory - nie einen Startabbruch.
 */
async function openPluginLockStore(
  options: PluginLockStoreFromEnvOptions,
): Promise<PluginLockStoreHandle> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((message: string) => console.log(message));
  const warn = options.warn ?? ((message: string, error?: unknown) => console.warn(message, error ?? ''));
  // Sentinel hat Vorrang vor REDIS_URL: aktueller Master wird aufgelöst.
  let rawUrl = typeof env.REDIS_URL === 'string' ? env.REDIS_URL.trim() : '';
  try {
    const resolved = await resolveRedisUrl(env);
    if (resolved) {
      rawUrl = resolved.url;
      if (resolved.source === 'sentinel') {
        log(`[locks] Redis Sentinel: Master '${resolved.master}' → ${rawUrl.replace(/\/\/[^@]*@/, '//***@')}`);
      }
    }
  } catch (error) {
    warn('[locks] Redis Sentinel Auflösung fehlgeschlagen:', error instanceof Error ? error.message : error);
  }

  if (!rawUrl) {
    // Single-Instance-Default: keine Zeile, kein Verhalten aendert sich.
    return { store: createMemoryPluginLockStore(), close: async () => {} };
  }

  const url = normalizeRedisUrl(rawUrl);
  if (!url) {
    warn('[locks] REDIS_URL hat kein redis://- oder rediss://-Schema – Lock-Store bleibt pro Prozess (Memory).');
    return { store: createMemoryPluginLockStore(), close: async () => {} };
  }

  // Wiederverbindbarer Client: bei Fehler Master neu auflösen (Sentinel-Failover).
  const reconnectable = createReconnectableClient({
    env,
    log,
    warn,
    createClient: options.createClient
      ? async (u) => options.createClient!(u)
      : undefined,
  });
  // Initial verbinden (nutzt dieselbe Auflösung; setzt den Proxy).
  const opened = await reconnectable.refresh();
  if (!opened) {
    warn('[locks] Redis-Lock-Store nicht erreichbar – Plugin-Locks bleiben pro Prozess (Memory).');
    await reconnectable.close().catch(() => {});
    return { store: createMemoryPluginLockStore(), close: async () => {} };
  }

  const client = reconnectable.client as unknown as LockRedisClient;
  const store = withMemoryFallback(
    createRedisPluginLockStore(client, { prefix: options.prefix }),
    { log, recover: () => reconnectable.refresh() },
  );
  log(`[locks] Redis-Lock-Store aktiv (${url.replace(/\/\/[^@]*@/, '//***@')}) – Plugin-Locks gelten instanzuebergreifend (Re-Connect aktiv).`);
  return {
    store,
    client,
    close: async () => {
      await store.close().catch(() => { /* best effort */ });
      await reconnectable.close().catch(() => { /* best effort */ });
    },
  };
}
