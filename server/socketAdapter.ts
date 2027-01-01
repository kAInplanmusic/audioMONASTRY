/**
 * audioMONASTRY · Socket.IO-Redis-Adapter (AUDIT-2026-10-30 P1-008)
 * =================================================================
 * Ohne Adapter lebt die Raumliste im Prozess: zwei App-Instanzen hinter dem
 * Loadbalancer sehen verschiedene Raeume, `socket.to(room)` erreicht nur die
 * eigenen Clients. Der Adapter legt die Raum-/Broadcast-Ebene auf Redis (Pub/Sub).
 *
 * Vertrag dieses Helfers:
 *   * KEIN `REDIS_URL` und kein Sentinel -> nichts tun, `active: false`, kein Log
 *     (Single-Instance ist der Default und bleibt unveraendert).
 *   * `REDIS_SENTINEL_HOSTS` gesetzt -> aktueller Master wird aufgelöst (Vorrang).
 *   * `REDIS_URL` mit falschem Schema -> warnen, Memory-Adapter bleibt.
 *   * Verbindung/Ping scheitern -> warnen, Memory-Adapter bleibt, Teil-Clients
 *     werden sauber geschlossen (kein halb aufgebauter Adapter).
 *   * `close()` schliesst Adapter und Clients - fuer Shutdown und Tests.
 */
import { normalizeRedisUrl, type LockRedisClient } from './lockStore';
import { resolveRedisUrl } from './redisSentinel';

export interface SocketAdapterOptions {
  redisUrl?: string;
  log?: (message: string) => void;
  warn?: (message: string, error?: unknown) => void;
  /** Test-Haken: Client-Fabrik statt `redis.createClient`. */
  createClient?: (url: string) => any;
  /** Test-Haken: Adapter-Fabrik statt `@socket.io/redis-adapter`. */
  createAdapter?: (pubClient: any, subClient: any) => any;
}

export interface SocketAdapterHandle {
  active: boolean;
  /** Warum kein Adapter aktiv ist (Diagnose/Ops). */
  reason?: 'no-redis' | 'invalid-url' | 'connect-failed' | 'sentinel-failed';
  /** Verbindung fuer Session-Persistenz/Snapshots (nur wenn aktiv). */
  client?: LockRedisClient;
  close(): Promise<void>;
}

const noop = async (): Promise<void> => {};

/**
 * Schliesst einen Redis-Client, egal in welchem Zustand er ist. Fehler sind
 * hier erwartbar (doppeltes `quit` nach `adapter.close()`), sie duerfen den
 * Shutdown aber nicht aufhalten.
 */
async function closeClient(client: any, warn: (message: string, error?: unknown) => void): Promise<void> {
  if (!client) return;
  try {
    if (typeof client.isOpen === 'boolean' && !client.isOpen) return;
    if (typeof client.quit === 'function') {
      await client.quit();
      return;
    }
  } catch (error) {
    warn('[signaling] Redis-Client beim Schliessen:', error instanceof Error ? error.message : error);
  }
  try { client.disconnect?.(); } catch { /* best effort */ }
}

export async function attachRedisSocketAdapter(io: any, options: SocketAdapterOptions = {}): Promise<SocketAdapterHandle> {
  const log = options.log ?? ((message: string) => console.log(message));
  const warn = options.warn ?? ((message: string, error?: unknown) => console.warn(message, error ?? ''));

  // Sentinel hat Vorrang: aktueller Master wird aufgelöst. Sonst REDIS_URL / options.redisUrl.
  let rawUrl = typeof options.redisUrl === 'string' ? options.redisUrl.trim() : '';
  try {
    const resolved = await resolveRedisUrl(process.env);
    if (resolved) {
      rawUrl = resolved.url;
      if (resolved.source === 'sentinel') {
        log(`[signaling] Redis Sentinel: Master '${resolved.master}' → ${rawUrl.replace(/\/\/[^@]*@/, '//***@')}`);
      }
    }
  } catch (error) {
    warn('[signaling] Redis Sentinel Auflösung fehlgeschlagen:', error instanceof Error ? error.message : error);
    if (!rawUrl) return { active: false, reason: 'sentinel-failed', close: noop };
  }

  if (!rawUrl) return { active: false, reason: 'no-redis', close: noop };

  const url = normalizeRedisUrl(rawUrl);
  if (!url) {
    warn('[signaling] REDIS_URL ungueltig (Schema) – In-Memory-Adapter aktiv.');
    return { active: false, reason: 'invalid-url', close: noop };
  }

  let pubClient: any = null;
  let subClient: any = null;
  let adapter: any = null;
  try {
    const createClient = options.createClient ?? (async (clientUrl: string) => {
      // Lazy, damit ohne REDIS_URL kein Redis-Modul geladen wird.
      const mod = (await import('redis')) as any;
      return mod.createClient({ url: clientUrl });
    });
    const adapterFactory: any = options.createAdapter
      ?? (await import('@socket.io/redis-adapter')).createAdapter;

    pubClient = await createClient(url);
    subClient = pubClient.duplicate();
    pubClient.on?.('error', (error: unknown) => warn('[signaling] Redis-Pub-Client:', error instanceof Error ? error.message : error));
    subClient.on?.('error', (error: unknown) => warn('[signaling] Redis-Sub-Client:', error instanceof Error ? error.message : error));
    await Promise.all([pubClient.connect(), subClient.connect()]);
    adapter = adapterFactory(pubClient, subClient);
    io.adapter(adapter);
    log('[signaling] Redis-Adapter aktiv – Socket.IO-Raeume gelten instanzuebergreifend.');

    // Re-Connect: bei Client-Fehler Master neu auflösen und Adapter tauschen.
    let closed = false;
    let reconnecting = false;
    const RECONNECT_COOLDOWN_MS = 5_000;

    const reconnect = async (): Promise<void> => {
      if (closed || reconnecting) return;
      reconnecting = true;
      try {
        await new Promise((r) => setTimeout(r, RECONNECT_COOLDOWN_MS));
        if (closed) return;
        const resolved = await resolveRedisUrl(process.env);
        if (!resolved) {
          warn('[signaling] Re-Connect: keine Redis-URL auflösbar');
          return;
        }
        const nextUrl = normalizeRedisUrl(resolved.url);
        if (!nextUrl) return;
        const nextPub = await createClient(nextUrl);
        const nextSub = nextPub.duplicate();
        nextPub.on?.('error', (error: unknown) => warn('[signaling] Redis-Pub-Client:', error instanceof Error ? error.message : error));
        nextSub.on?.('error', (error: unknown) => {
          warn('[signaling] Redis-Sub-Client:', error instanceof Error ? error.message : error);
          void reconnect();
        });
        await Promise.all([nextPub.connect(), nextSub.connect()]);
        const nextAdapter = adapterFactory(nextPub, nextSub);
        const prevAdapter = adapter;
        const prevPub = pubClient;
        const prevSub = subClient;
        adapter = nextAdapter;
        pubClient = nextPub;
        subClient = nextSub;
        io.adapter(nextAdapter);
        log(`[signaling] Redis-Adapter neu verbunden (${nextUrl.replace(/\/\/[^@]*@/, '//***@')})`);
        try { await prevAdapter?.close?.(); } catch { /* best effort */ }
        await closeClient(prevSub, warn);
        await closeClient(prevPub, warn);
        // Fehler am neuen Pub ebenfalls beobachten.
        nextPub.on?.('error', () => { void reconnect(); });
      } catch (error) {
        warn('[signaling] Redis-Adapter Re-Connect fehlgeschlagen:', error instanceof Error ? error.message : error);
      } finally {
        reconnecting = false;
      }
    };

    pubClient.on?.('error', () => { void reconnect(); });
    subClient.on?.('error', () => { void reconnect(); });

    return {
      active: true,
      client: pubClient as LockRedisClient,
      async close() {
        closed = true;
        try { await adapter.close?.(); } catch (error) {
          warn('[signaling] Redis-Adapter schliessen:', error instanceof Error ? error.message : error);
        }
        await closeClient(subClient, warn);
        await closeClient(pubClient, warn);
      },
    };
  } catch (error) {
    warn('[signaling] Redis-Adapter nicht aktiv – Socket.IO bleibt prozesslokal:', error instanceof Error ? error.message : error);
    await closeClient(subClient, warn);
    await closeClient(pubClient, warn);
    return { active: false, reason: 'connect-failed', close: noop };
  }
}
