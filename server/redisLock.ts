/**
 * audioMONASTRY · Redis-Lock mit Heartbeat
 * ========================================
 * FileLock (wx) hat kein Lease: ein langer Halter wird nach staleMs enteignet,
 * ein toter Halter blockiert bis zum Timeout.
 *
 * Dieser Lock ist ein Lease:
 *   - Acquire: SET key token NX PX
 *   - Heartbeat: solange der Token noch unserer ist, PEXPIRE verlängern
 *   - Release: DEL nur wenn Token noch unserer ist (Lua)
 *   - Verloren: Heartbeat sieht fremden Token → LockLostError, fn wird abgebrochen
 *
 * Ohne Redis (kein REDIS_URL / Sentinel) fällt der Aufrufer auf FileLock zurück.
 */
import { randomBytes } from 'node:crypto';
import { resolveRedisUrl } from './redisSentinel.ts';
import { withFileLock } from './fileLock.ts';

export interface RedisLockClient {
  set(key: string, value: string, options?: { NX?: boolean; PX?: number }): Promise<unknown> | unknown;
  get?(key: string): Promise<unknown> | unknown;
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> | unknown;
  quit?(): Promise<unknown> | unknown;
  disconnect?(): unknown;
  connect?(): Promise<unknown>;
  ping?(): Promise<unknown> | unknown;
  on?(event: string, listener: (error: unknown) => void): unknown;
}

export interface RedisLockOptions {
  /** Lease-Dauer. Heartbeat verlängert alle ttl/3. */
  ttlMs?: number;
  /** Wie lange auf Acquire gewartet wird. */
  timeoutMs?: number;
  pollMs?: number;
  /** Test-Haken: fertiger Client statt eigener Verbindung. */
  client?: RedisLockClient;
  /** FileLock-Pfad, falls Redis nicht da ist. */
  fileLockPath?: string;
}

const DEFAULT_TTL_MS = 15_000;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_POLL_MS = 50;
const KEY_PREFIX = 'audiomonastry:dist-lock:';

export const LUA_EXTEND_IF_OWNER = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

export const LUA_RELEASE_IF_TOKEN = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

export class LockLostError extends Error {
  constructor(key: string) {
    super(`Redis-Lock verloren: ${key}`);
    this.name = 'LockLostError';
  }
}

export class LockTimeoutError extends Error {
  constructor(key: string) {
    super(`Redis-Lock nicht erhalten: ${key}`);
    this.name = 'LockTimeoutError';
  }
}

let shared: RedisLockClient | null = null;
let sharedUrl: string | null = null;

async function getSharedClient(): Promise<RedisLockClient | null> {
  const resolved = await resolveRedisUrl(process.env).catch(() => null);
  if (!resolved) return null;
  if (shared && sharedUrl === resolved.url) return shared;
  const mod = (await import('redis')) as unknown as {
    createClient: (opts: { url: string }) => RedisLockClient;
  };
  const client = mod.createClient({ url: resolved.url });
  client.on?.('error', () => { /* reconnectable Nutzer loggt selbst */ });
  if (typeof client.connect === 'function') await client.connect();
  shared = client;
  sharedUrl = resolved.url;
  return client;
}

function token(): string {
  return `${process.pid}:${randomBytes(8).toString('hex')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function extend(client: RedisLockClient, key: string, owner: string, ttlMs: number): Promise<boolean> {
  if (typeof client.eval === 'function') {
    const result = await client.eval(LUA_EXTEND_IF_OWNER, {
      keys: [key],
      arguments: [owner, String(ttlMs)],
    });
    return Number(result) === 1;
  }
  const current = await client.get?.(key);
  if (current !== owner) return false;
  const again = await client.set(key, owner, { PX: ttlMs });
  return again === 'OK' || again === true;
}

async function release(client: RedisLockClient, key: string, owner: string): Promise<void> {
  if (typeof client.eval === 'function') {
    await client.eval(LUA_RELEASE_IF_TOKEN, { keys: [key], arguments: [owner] });
    return;
  }
  const current = await client.get?.(key);
  if (current === owner) await client.set(key, '', { PX: 1 });
}

/**
 * Führt `fn` unter einem Redis-Lease mit Heartbeat aus.
 * Ohne Redis und mit `fileLockPath`: FileLock.
 * Ohne beides: `fn` direkt (Single-Instance).
 */
export async function withRedisLock<T>(
  name: string,
  fn: () => Promise<T>,
  options: RedisLockOptions = {},
): Promise<T> {
  const client = options.client ?? await getSharedClient().catch(() => null);
  if (!client) {
    if (options.fileLockPath) return withFileLock(options.fileLockPath, fn);
    return fn();
  }

  const key = name.startsWith(KEY_PREFIX) ? name : `${KEY_PREFIX}${name}`;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const owner = token();
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    const result = await client.set(key, owner, { NX: true, PX: ttlMs });
    if (result === 'OK' || result === true) {
      acquired = true;
      break;
    }
    if (Date.now() >= deadline) throw new LockTimeoutError(key);
    await sleep(pollMs);
  }

  let lost = false;
  let rejectLost: ((error: Error) => void) | null = null;
  const lostPromise = new Promise<never>((_, reject) => { rejectLost = reject; });
  const beat = setInterval(() => {
    void extend(client, key, owner, ttlMs).then((ok) => {
      if (!ok) {
        lost = true;
        rejectLost?.(new LockLostError(key));
      }
    }).catch(() => {
      lost = true;
      rejectLost?.(new LockLostError(key));
    });
  }, Math.max(200, Math.floor(ttlMs / 3)));

  try {
    return await Promise.race([fn(), lostPromise]);
  } finally {
    clearInterval(beat);
    if (!lost) await release(client, key, owner).catch(() => {});
  }
}
