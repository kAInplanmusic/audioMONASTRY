/**
 * audioMONASTRY · Redis Sentinel – Master-Auflösung
 * =================================================
 * Ohne Sentinel ist ein einzelner Redis Single Point of Failure: fällt er aus
 * oder wird unerreichbar, fällt der Lock-Store dauerhaft auf Memory und
 * erzeugt Split-Brain mit Instanzen, die Redis noch sehen.
 *
 * Dieses Modul löst den aktuellen Master über Sentinel auf
 * (`SENTINEL get-master-addr-by-name`) und liefert eine redis://-URL.
 * Die eigentliche Client-Erzeugung bleibt beim Aufrufer (node-redis),
 * damit Lock-Store und Socket-Adapter denselben Resolver teilen.
 *
 * Konfiguration (Env):
 *   REDIS_SENTINEL_HOSTS=host1:26379,host2:26379,host3:26379
 *   REDIS_SENTINEL_MASTER=mymaster          (Default: mymaster)
 *   REDIS_PASSWORD=...                      (optional, für den Master)
 *   REDIS_SENTINEL_PASSWORD=...             (optional, AUTH gegen Sentinels)
 *   REDIS_TLS=1                             (rediss:// für Master und Sentinels)
 *   REDIS_TLS_CA_FILE=...                   (optional, CA für TLS)
 *   REDIS_URL                               (Fallback, wenn kein Sentinel)
 *
 * Dauerhaftes Abo: `+switch-master` auf einem Sentinel. Failover wird
 * erkannt, ohne auf einen Fehler am Master zu warten.
 *
 * Sentinel hat Vorrang vor REDIS_URL, wenn Hosts gesetzt sind.
 */
import { readFileSync } from 'node:fs';

export interface SentinelEndpoint {
  host: string;
  port: number;
}

export interface SentinelConfig {
  sentinels: SentinelEndpoint[];
  masterName: string;
  /** Passwort des Masters (redis://:pass@master). */
  password?: string;
  /** Passwort der Sentinels (AUTH vor get-master-addr-by-name). */
  sentinelPassword?: string;
  /** rediss:// statt redis:// für Master und Sentinels. */
  tls?: boolean;
  /** CA-Datei für TLS (optional). */
  tlsCaFile?: string;
}

export interface ResolveMasterOptions {
  /** Injizierbar für Tests: fragt einen Sentinel und liefert [host, port] oder wirft. */
  querySentinel?: (endpoint: SentinelEndpoint, masterName: string) => Promise<[string, number]>;
  timeoutMs?: number;
}

const DEFAULT_MASTER = 'mymaster';
const DEFAULT_SENTINEL_PORT = 26379;

/** `host:port,host2,host3:26380` → Endpoints. Port default 26379. */
export function parseSentinelHosts(raw: string | undefined | null): SentinelEndpoint[] {
  if (!raw) return [];
  const out: SentinelEndpoint[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const idx = trimmed.lastIndexOf(':');
    if (idx > 0 && /^\d+$/.test(trimmed.slice(idx + 1))) {
      const host = trimmed.slice(0, idx);
      const port = Number(trimmed.slice(idx + 1));
      if (host && port > 0 && port < 65536) out.push({ host, port });
    } else {
      out.push({ host: trimmed, port: DEFAULT_SENTINEL_PORT });
    }
  }
  return out;
}

/** Liest Sentinel-Konfiguration aus Env. `null`, wenn keine Hosts gesetzt. */
export function sentinelConfigFromEnv(env: Record<string, string | undefined> = process.env): SentinelConfig | null {
  const sentinels = parseSentinelHosts(env.REDIS_SENTINEL_HOSTS);
  if (sentinels.length === 0) return null;
  const masterName = (env.REDIS_SENTINEL_MASTER ?? DEFAULT_MASTER).trim() || DEFAULT_MASTER;
  const password = (env.REDIS_PASSWORD ?? '').trim() || undefined;
  const sentinelPassword = (env.REDIS_SENTINEL_PASSWORD ?? '').trim() || undefined;
  const tls = ['1', 'true', 'yes', 'on'].includes((env.REDIS_TLS ?? '').trim().toLowerCase());
  const tlsCaFile = (env.REDIS_TLS_CA_FILE ?? '').trim() || undefined;
  return { sentinels, masterName, password, sentinelPassword, tls, tlsCaFile };
}

/** Baut eine redis://-URL aus Host/Port und optionalem Passwort. */

function tlsSocket(tls: boolean | undefined, caFile?: string): { tls?: boolean; ca?: Buffer; connectTimeout: number } {
  const socket: { tls?: boolean; ca?: Buffer; connectTimeout: number } = { connectTimeout: 2000 };
  if (tls) {
    socket.tls = true;
    if (caFile) socket.ca = readFileSync(caFile);
  }
  return socket;
}

export function masterUrl(host: string, port: number, password?: string, tls = false): string {
  const auth = password ? `:${encodeURIComponent(password)}@` : '';
  return `${tls ? 'rediss' : 'redis'}://${auth}${host}:${port}`;
}

/** Mehrheit der konfigurierten Sentinels. 1→1, 2→2, 3→2, 5→3. */
export function quorumOf(sentinelCount: number): number {
  if (sentinelCount <= 1) return 1;
  return Math.floor(sentinelCount / 2) + 1;
}

export interface MasterVote {
  endpoint: SentinelEndpoint;
  host: string;
  port: number;
}

/**
 * Fragt ALLE Sentinels und akzeptiert nur eine Adresse, für die das Quorum
 * (Mehrheit der konfigurierten Sentinels) stimmt. Ein einzelner Sentinel,
 * der einen anderen Master nennt, gewinnt nicht.
 */
export async function resolveMaster(
  config: SentinelConfig,
  options: ResolveMasterOptions = {},
): Promise<{ host: string; port: number; url: string; via: SentinelEndpoint; votes: number; quorum: number }> {
  const query = options.querySentinel ?? ((ep, name) => defaultQuerySentinel(ep, name, config.sentinelPassword, config.tls));
  const votes = new Map<string, MasterVote[]>();
  const errors: string[] = [];
  const replies = await Promise.all(config.sentinels.map(async (endpoint) => {
    try {
      const [host, port] = await query(endpoint, config.masterName);
      if (!host || !Number.isInteger(port) || port <= 0) {
        return { endpoint, error: 'invalid addr' as const };
      }
      return { endpoint, host, port };
    } catch (error) {
      return { endpoint, error: error instanceof Error ? error.message : String(error) };
    }
  }));
  for (const reply of replies) {
    if ('error' in reply) {
      errors.push(`${reply.endpoint.host}:${reply.endpoint.port}: ${reply.error}`);
      continue;
    }
    const id = `${reply.host}:${reply.port}`;
    const list = votes.get(id) ?? [];
    list.push({ endpoint: reply.endpoint, host: reply.host, port: reply.port });
    votes.set(id, list);
  }
  const quorum = quorumOf(config.sentinels.length);
  let best: MasterVote[] | null = null;
  for (const list of votes.values()) {
    if (!best || list.length > best.length) best = list;
  }
  if (!best || best.length < quorum) {
    const tally = [...votes.entries()].map(([id, list]) => `${id}=${list.length}`).join(', ') || 'keine Stimmen';
    throw new Error(
      `Redis Sentinel: kein Quorum für '${config.masterName}' `
      + `(braucht ${quorum}/${config.sentinels.length}, Stand: ${tally}; ${errors.join('; ') || 'keine Fehler'})`,
    );
  }
  const winner = best[0];
  return {
    host: winner.host,
    port: winner.port,
    url: masterUrl(winner.host, winner.port, config.password, config.tls),
    via: winner.endpoint,
    votes: best.length,
    quorum,
  };
}

/**
 * Default-Query: kurzer node-redis-Client gegen den Sentinel,
 * `SENTINEL get-master-addr-by-name <name>`.
 */
async function defaultQuerySentinel(endpoint: SentinelEndpoint, masterName: string, sentinelPassword?: string, tls = false): Promise<[string, number]> {
  const mod = (await import('redis')) as unknown as {
    createClient: (opts: { url: string; socket?: { connectTimeout?: number } }) => {
      connect: () => Promise<unknown>;
      sendCommand: (args: string[]) => Promise<unknown>;
      quit: () => Promise<unknown>;
      disconnect: () => void;
    };
  };
  const client = mod.createClient({
    url: `${tls ? 'rediss' : 'redis'}://${endpoint.host}:${endpoint.port}`,
    socket: tlsSocket(tls),
  });
  try {
    await client.connect();
    if (sentinelPassword) await client.sendCommand(['AUTH', sentinelPassword]);
    const reply = await client.sendCommand(['SENTINEL', 'get-master-addr-by-name', masterName]);
    if (!Array.isArray(reply) || reply.length < 2) {
      throw new Error('unexpected sentinel reply');
    }
    const host = String(reply[0]);
    const port = Number(reply[1]);
    if (!host || !Number.isFinite(port)) throw new Error('empty master addr');
    return [host, port];
  } finally {
    try { await client.quit(); } catch { try { client.disconnect(); } catch { /* ignore */ } }
  }
}

/**
 * Liefert die zu verwendende Redis-URL:
 *   1. Sentinel (wenn konfiguriert) → aktueller Master
 *   2. sonst REDIS_URL (direkt)
 *   3. sonst null
 */
export async function resolveRedisUrl(
  env: Record<string, string | undefined> = process.env,
  options: ResolveMasterOptions = {},
): Promise<{ url: string; source: 'sentinel' | 'direct'; master?: string } | null> {
  const sentinel = sentinelConfigFromEnv(env);
  if (sentinel) {
    const resolved = await resolveMaster(sentinel, options);
    return { url: resolved.url, source: 'sentinel', master: sentinel.masterName };
  }
  const direct = typeof env.REDIS_URL === 'string' ? env.REDIS_URL.trim() : '';
  if (!direct) return null;
  return { url: direct, source: 'direct' };
}

/**
 * Prüft nach dem Connect, dass der Knoten wirklich Master ist.
 * `INFO replication` muss `role:master` enthalten. Sonst wirft die Funktion.
 */
export async function assertMasterRole(
  client: { sendCommand?: (args: string[]) => Promise<unknown> },
): Promise<void> {
  if (typeof client.sendCommand !== 'function') return;
  const info = await client.sendCommand(['INFO', 'replication']);
  const textInfo = typeof info === 'string' ? info : String(info ?? '');
  if (!/role:master\b/.test(textInfo)) {
    const role = textInfo.match(/role:(\S+)/)?.[1] ?? 'unknown';
    throw new Error(`Redis-Knoten ist kein Master (role:${role})`);
  }
}

// ---------------------------------------------------------------------------
// Dauerhaftes Sentinel-Abo (+switch-master)
// ---------------------------------------------------------------------------

/** `+switch-master`: `<name> <oldIp> <oldPort> <newIp> <newPort>` */
export function parseSwitchMaster(message: string): {
  name: string; oldHost: string; oldPort: number; newHost: string; newPort: number;
} | null {
  const parts = message.trim().split(/\s+/);
  if (parts.length < 5) return null;
  const oldPort = Number(parts[2]);
  const newPort = Number(parts[4]);
  if (!parts[0] || !parts[1] || !parts[3] || !Number.isInteger(oldPort) || !Number.isInteger(newPort)) return null;
  return { name: parts[0], oldHost: parts[1], oldPort, newHost: parts[3], newPort };
}

export interface SentinelWatch {
  close(): Promise<void>;
}

/**
 * Hält eine Verbindung zu einem Sentinel und abonniert `+switch-master`.
 * Bei Failover für unseren Master ruft es `onSwitch` auf. Fällt der Sentinel
 * aus, wird der nächste genommen. Das ist das dauerhafte Abo: Failover wird
 * erkannt, ohne auf einen Fehler am Master zu warten.
 */
/**
 * Sammelt +switch-master-Stimmen. Eine Adresse gilt erst, wenn das Quorum
 * der Sentinels innerhalb des Fensters denselben neuen Master nennt.
 * Ein einzelner Sentinel kann den Wechsel nicht auslösen.
 */
export function acceptSwitchVote(
  votes: Map<string, Set<string>>,
  sentinelId: string,
  next: { host: string; port: number },
  quorum: number,
): { host: string; port: number; votes: number } | null {
  const id = `${next.host}:${next.port}`;
  for (const [key, set] of votes) {
    set.delete(sentinelId);
    if (set.size === 0) votes.delete(key);
  }
  const set = votes.get(id) ?? new Set<string>();
  set.add(sentinelId);
  votes.set(id, set);
  if (set.size < quorum) return null;
  votes.delete(id);
  return { host: next.host, port: next.port, votes: set.size };
}

/**
 * Parallele Abos auf ALLEN Sentinels. Fällt einer aus, bleiben die anderen
 * aktiv und er wird einzeln neu verbunden. Ein Failover wird nur weitergegeben,
 * wenn das Quorum denselben neuen Master nennt.
 */
export function startSentinelWatch(
  config: SentinelConfig,
  onSwitch: (next: { host: string; port: number }) => void,
  options: { log?: (m: string) => void; warn?: (m: string, e?: unknown) => void } = {},
): SentinelWatch {
  const log = options.log ?? ((m: string) => console.log(m));
  const warn = options.warn ?? ((m: string, e?: unknown) => console.warn(m, e ?? ''));
  const quorum = quorumOf(config.sentinels.length);
  const votes = new Map<string, Set<string>>();
  let closed = false;
  const clients: Array<{ quit?: () => Promise<unknown>; disconnect?: () => void } | null> =
    config.sentinels.map(() => null);

  const watchOne = async (index: number): Promise<void> => {
    const endpoint = config.sentinels[index];
    const sentinelId = `${endpoint.host}:${endpoint.port}`;
    while (!closed) {
      try {
        const mod = (await import('redis')) as unknown as {
          createClient: (opts: { url: string; socket?: { tls?: boolean; ca?: Buffer; connectTimeout: number } }) => {
            connect: () => Promise<unknown>;
            subscribe: (channel: string, listener: (message: string) => void) => Promise<unknown>;
            quit: () => Promise<unknown>;
            disconnect: () => void;
            sendCommand: (args: string[]) => Promise<unknown>;
            on: (event: string, listener: (error: unknown) => void) => void;
          };
        };
        const scheme = config.tls ? 'rediss' : 'redis';
        const client = mod.createClient({
          url: `${scheme}://${endpoint.host}:${endpoint.port}`,
          socket: tlsSocket(config.tls, config.tlsCaFile),
        });
        clients[index] = client;
        client.on('error', (error) => warn(`[sentinel] ${sentinelId}:`, error));
        await client.connect();
        if (config.sentinelPassword) await client.sendCommand(['AUTH', config.sentinelPassword]);
        log(`[sentinel] Abo aktiv auf ${sentinelId} (Quorum ${quorum}/${config.sentinels.length})`);
        await client.subscribe('+switch-master', (message) => {
          const parsed = parseSwitchMaster(message);
          if (!parsed || parsed.name !== config.masterName) return;
          const accepted = acceptSwitchVote(
            votes,
            sentinelId,
            { host: parsed.newHost, port: parsed.newPort },
            quorum,
          );
          if (!accepted) {
            log(`[sentinel] Stimme ${sentinelId} → ${parsed.newHost}:${parsed.newPort} (noch kein Quorum)`);
            return;
          }
          log(`[sentinel] Quorum ${accepted.votes}/${config.sentinels.length}: Master → ${accepted.host}:${accepted.port}`);
          onSwitch({ host: accepted.host, port: accepted.port });
        });
        await new Promise<void>((resolve) => {
          const timer = setInterval(() => { if (closed) { clearInterval(timer); resolve(); } }, 500);
        });
      } catch (error) {
        warn(`[sentinel] Abo auf ${sentinelId} verloren:`, error instanceof Error ? error.message : error);
        await new Promise((r) => setTimeout(r, 2000));
      } finally {
        const client = clients[index];
        clients[index] = null;
        try { await client?.quit?.(); } catch { try { client?.disconnect?.(); } catch { /* ignore */ } }
      }
    }
  };

  for (let i = 0; i < config.sentinels.length; i += 1) void watchOne(i);
  return {
    async close() {
      closed = true;
      await Promise.all(clients.map(async (client) => {
        try { await client?.quit?.(); } catch { try { client?.disconnect?.(); } catch { /* ignore */ } }
      }));
    },
  };
}

// ---------------------------------------------------------------------------
// Re-Connect: bei Verbindungsverlust Master neu auflösen
// ---------------------------------------------------------------------------

export interface ReconnectableClientOptions {
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  warn?: (message: string, error?: unknown) => void;
  /** Mindestabstand zwischen zwei Re-Resolve-Versuchen. */
  cooldownMs?: number;
  /** Test-Haken: Client-Fabrik. */
  createClient?: (url: string) => Promise<LockRedisLike>;
  /** Test-Haken: Master-Auflösung. */
  resolve?: typeof resolveRedisUrl;
}

/** Minimaler Client, den der Proxy und die Fabrik brauchen. */
export interface LockRedisLike {
  get?(key: string): Promise<unknown> | unknown;
  set?(key: string, value: string, options?: { NX?: boolean; XX?: boolean; PX?: number }): Promise<unknown> | unknown;
  del?(...keys: string[]): Promise<unknown> | unknown;
  keys?(pattern: string): Promise<unknown> | unknown;
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> | unknown;
  ping?(): Promise<unknown> | unknown;
  quit?(): Promise<unknown> | unknown;
  disconnect?(): unknown;
  connect?(): Promise<unknown>;
  on?(event: string, listener: (error: unknown) => void): unknown;
  duplicate?(): LockRedisLike;
}

export interface ReconnectableHandle {
  /** Proxy, der immer auf den aktuellen Client delegiert. */
  client: LockRedisLike;
  /** Löst Master neu auf und tauscht den Client. `true` = wieder verbunden. */
  refresh(): Promise<boolean>;
  /** Aktuelle URL (für Diagnose). */
  currentUrl(): string | null;
  close(): Promise<void>;
}

/**
 * Hält einen Redis-Client und kann ihn nach Sentinel-Failover ersetzen.
 * Methoden am Proxy werfen, wenn kein Client da ist – der Aufrufer (Fallback)
 * fängt das und kann `refresh()` anstoßen.
 */
export function createReconnectableClient(options: ReconnectableClientOptions = {}): ReconnectableHandle {
  const log = options.log ?? ((m: string) => console.log(m));
  const warn = options.warn ?? ((m: string, e?: unknown) => console.warn(m, e ?? ''));
  const cooldownMs = options.cooldownMs ?? 5_000;
  const resolve = options.resolve ?? resolveRedisUrl;
  const env = options.env ?? process.env;

  let current: LockRedisLike | null = null;
  let currentUrlValue: string | null = null;
  let lastAttempt = 0;
  let refreshing: Promise<boolean> | null = null;
  let watch: SentinelWatch | null = null;

  const sentinel = sentinelConfigFromEnv(env);
  if (sentinel) {
    watch = startSentinelWatch(sentinel, () => { void refresh(); }, { log, warn });
  }

  async function closeCurrent(): Promise<void> {
    const c = current;
    current = null;
    if (!c) return;
    try { await c.quit?.(); } catch { try { c.disconnect?.(); } catch { /* ignore */ } }
  }

  async function closeAll(): Promise<void> {
    await watch?.close().catch(() => {});
    watch = null;
    await closeCurrent();
  }

  async function open(url: string): Promise<LockRedisLike> {
    let client: LockRedisLike;
    if (options.createClient) {
      client = await options.createClient(url);
    } else {
      const mod = (await import('redis')) as unknown as {
        createClient: (opts: { url: string }) => LockRedisLike;
      };
      client = mod.createClient({ url });
    }
    client.on?.('error', (error: unknown) => {
      warn('[redis] Client-Fehler:', error instanceof Error ? error.message : error);
    });
    if (typeof client.connect === 'function') await client.connect();
    if (typeof client.ping === 'function') await client.ping();
    if (typeof (client as { sendCommand?: unknown }).sendCommand === 'function') {
      await assertMasterRole(client as { sendCommand: (args: string[]) => Promise<unknown> });
    }
    return client;
  }

  async function doRefresh(): Promise<boolean> {
    const now = Date.now();
    if (now - lastAttempt < cooldownMs && current) return true;
    lastAttempt = now;
    try {
      const resolved = await resolve(env);
      if (!resolved) {
        log('[redis] Re-Connect: keine Redis-URL auflösbar');
        return false;
      }
      // Gleicher Master und Client lebt → nichts tun.
      if (resolved.url === currentUrlValue && current) return true;
      const next = await open(resolved.url);
      await closeCurrent();
      current = next;
      currentUrlValue = resolved.url;
      log(`[redis] Re-Connect: verbunden mit ${resolved.url.replace(/\/\/[^@]*@/, '//***@')} (${resolved.source}${resolved.master ? ':' + resolved.master : ''})`);
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      log(`[redis] Re-Connect fehlgeschlagen: ${msg}`);
      return false;
    }
  }

  function refresh(): Promise<boolean> {
    if (refreshing) return refreshing;
    refreshing = doRefresh().finally(() => { refreshing = null; });
    return refreshing;
  }

  const proxy: LockRedisLike = {
    get: (key) => { if (!current?.get) throw new Error('redis disconnected'); return current.get(key); },
    set: (key, value, opts) => { if (!current?.set) throw new Error('redis disconnected'); return current.set(key, value, opts); },
    del: (...keys) => { if (!current?.del) throw new Error('redis disconnected'); return current.del(...keys); },
    keys: (pattern) => { if (!current?.keys) throw new Error('redis disconnected'); return current.keys(pattern); },
    eval: (script, opts) => { if (!current?.eval) throw new Error('redis disconnected'); return current.eval(script, opts); },
    ping: () => { if (!current?.ping) throw new Error('redis disconnected'); return current.ping(); },
    on: (event, listener) => current?.on?.(event, listener),
    quit: () => closeCurrent(),
    disconnect: () => { void closeCurrent(); },
  };

  return {
    client: proxy,
    refresh,
    currentUrl: () => currentUrlValue,
    close: closeAll,
  };
}
