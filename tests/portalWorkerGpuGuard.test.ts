/** GPU-Wächter im Portal: letzte Sicherung gegen vergessene Vast-GPUs (Betreiber 2026-12-26). */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import portalWorker from '../services/portal-worker/src/index.js';
import { decide, GPU_LABEL_PREFIX, GRACE_MS, IDLE_MS, probeApp } from '../services/portal-worker/src/gpuGuard.js';

const T0 = 1_800_000_000_000;
const MIN = 60_000;
type Gpu = { id: number; label: string | null };
type Options = {
  gpus?: Gpu[]; stuck?: number[]; servers?: { name: string; status: string }[]; hetznerStatus?: number;
  app?: () => Response; vastStatus?: number; state?: object; pause?: string; rentsOnServerDelete?: Gpu; env?: Record<string, unknown>;
};

const signal = (verdict: string, ageMin = 0) => () => Response.json({ verdict, activityAgeSec: ageMin * 60 });
const down = () => { throw new TypeError('connect'); };

function world({ gpus = [], stuck = [], servers = [], hetznerStatus = 200, app = down, vastStatus = 200, state, pause, rentsOnServerDelete: rented, env: extra }: Options = {}) {
  const calls: string[] = [];
  let live = [...gpus];
  const kv = new Map<string, string>();
  if (state) kv.set('state', JSON.stringify(state));
  if (pause) kv.set('pause', pause);
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    if (url.host === 'console.vast.ai') {
      if (vastStatus !== 200) return new Response('{}', { status: vastStatus });
      if (method === 'DELETE') {
        const id = Number(url.pathname.split('/').at(-2));
        calls.push(`gpu-delete ${id}`);
        if (stuck.includes(id)) return new Response('{}', { status: 500 });
        live = live.filter((x) => x.id !== id);
        return Response.json({ success: true });
      }
      expect(url.pathname).toBe('/api/v1/instances/'); // ohne Schrägstrich antwortet Vast mit 301
      return Response.json({ instances: live });
    }
    if (url.host === 'audiomonastry.de') { calls.push('probe'); return app(); }
    if (url.pathname === '/v1/servers' && method === 'GET') return Response.json(hetznerStatus === 200 ? { servers: servers.map((s, id) => ({ id, ...s })) } : { error: {} }, { status: hetznerStatus });
    if (method === 'DELETE' && url.pathname.includes('/rrsets/')) { calls.push(`dns ${url.pathname.split('/').at(-2)}`); return Response.json({}); }
    if (url.pathname.endsWith('/create_image')) { calls.push('snapshot'); return Response.json({ action: { id: 1 }, image: { id: 1 } }); }
    if (url.pathname.startsWith('/v1/actions/')) return Response.json({ action: { status: 'success' } });
    if (method === 'DELETE' && url.pathname.startsWith('/v1/servers/')) { calls.push('server-delete'); if (rented && !live.includes(rented)) live = [...live, rented]; return Response.json({}); }
    return Response.json({});
  }));
  const env = {
    ADMIN_USER: 'a', ADMIN_PASSWORD: 'b', SESSION_SECRET: 'c', HCLOUD_TOKEN: 'd', STUDIO_ACCESS_TOKEN: 'studio', SCRAPE_TOKEN: 'scrape',
    VAST_API_KEY: 'vast-test-only', VAST_PAUSE_MS: '0',
    GPU_GUARD: {
      get: async (key: string, type?: string) => { const v = kv.get(key) ?? null; return v && type === 'json' ? JSON.parse(v) : v; },
      put: async (key: string, value: string) => { kv.set(key, value); },
    },
    ...extra,
  };
  return {
    calls, live: () => live, state: () => JSON.parse(kv.get('state') ?? '{}'),
    stop: async () => {
      const login = await portalWorker.fetch(new Request('https://audiomonastry.de/api/login', {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://audiomonastry.de' }, body: JSON.stringify({ user: 'a', pass: 'b' }),
      }), env);
      const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
      return portalWorker.fetch(new Request('https://audiomonastry.de/api/stop', { method: 'POST', headers: { cookie } }), env);
    },
    run: (now = T0) => { vi.setSystemTime(now); return portalWorker.scheduled({}, env); },
  };
}

const OWN: Gpu[] = [{ id: 1, label: 'audiomonastry-vast-brain-1' }, { id: 2, label: 'audiomonastry-vast-ears-hedge-1' }];
const FOREIGN: Gpu[] = [{ id: 8, label: 'fremd' }, { id: 9, label: null }];
const RUNNING = [{ name: 'audiomonastry-app-1', status: 'running' }, { name: 'audiomonastry-edge-1', status: 'running' }];
const APP_OFF = [{ name: 'audiomonastry-app-1', status: 'off' }, { name: 'audiomonastry-edge-1', status: 'running' }];

describe('GPU-Wächter im Portal-Cron', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  const setup = (options?: Options) => { vi.useFakeTimers({ toFake: ['Date'] }); return world(options); };

  it('löscht beim Abbau zuerst die GPUs, die Server erst im nächsten Lauf, und lässt fremde GPUs stehen', async () => {
    const w = setup({ gpus: [...OWN, ...FOREIGN], servers: APP_OFF });
    await w.run();
    expect(w.calls).toEqual(['gpu-delete 1', 'gpu-delete 2']);
    expect(w.live()).toEqual(FOREIGN);
    await w.run(T0 + 5 * MIN);
    expect(w.calls.filter((c) => c === 'server-delete')).toHaveLength(2);
    expect(w.calls.slice(-4)).toEqual(['dns @', 'dns www', 'dns sfu', 'dns master']); // Adressen sind abgegeben
  });

  it('löscht die Server auch dann, wenn eine GPU klemmt, und meldet das', async () => {
    const w = setup({ gpus: OWN, stuck: [1], servers: APP_OFF });
    await w.run();
    expect(w.live().map((x) => x.id)).toEqual([1]);
    expect(w.calls.filter((c) => c === 'server-delete')).toHaveLength(2);
    expect(w.state().result).toContain('NICHT BESTÄTIGT (1 übrig)');
  });

  it('löscht ohne Hetzner-Flotte nach 45 Minuten ohne Kontakt, nicht vorher', async () => {
    const w = setup({ gpus: OWN });
    for (let t = 0; t < 45; t += 5) await w.run(T0 + t * MIN);
    expect(w.live()).toHaveLength(2);
    await w.run(T0 + 45 * MIN);
    expect(w.live()).toHaveLength(0);
    expect(w.calls).not.toContain('probe'); // ohne app-1 gehört die DNS-Adresse womöglich Fremden: keine Tokens senden
  });

  it('löscht nie bei aktiver App und nie, wenn die App nur die Tokens ablehnt', async () => {
    const old = { instancesSince: 1, lastContact: 1, idleSince: 1 };
    for (const app of [signal('active'), () => Response.json({ error: 'x' }, { status: 401 })]) {
      const w = setup({ gpus: OWN, servers: RUNNING, app, state: old });
      await w.run();
      expect(w.live()).toHaveLength(2);
      expect(w.state().lastContact).toBe(T0);
    }
  });

  it('macht mit abgelehntem Hetzner-Schlüssel weiter und nennt ihn, statt "0 Server" zu melden', async () => {
    const w = setup({ gpus: OWN, hetznerStatus: 401, state: { instancesSince: T0 - 46 * MIN } });
    await w.run();
    expect(w.live()).toHaveLength(0);
    expect(w.calls).toContain('probe'); // Bestand unbekannt: laufende Show nicht ungeprüft abräumen
    expect(w.state().fleet).toContain('HTTP 401');
  });

  it('fehlender Schlüssel, unlesbares Inventar und fehlender Zustand sind Fehler, keine Entwarnung', async () => {
    for (const options of [{ env: { VAST_API_KEY: '' } }, { vastStatus: 401 }]) {
      const w = setup({ gpus: OWN, ...options });
      await w.run();
      expect(w.state().result).toContain('FEHLER');
    }
    const w = setup({ gpus: OWN, env: { GPU_GUARD: undefined }, state: { instancesSince: 1 } });
    await expect(w.run()).resolves.toBeUndefined();
    expect(w.live()).toHaveLength(2);
  });

  it('ein Vast-Fehler behält die laufende Karenz', async () => {
    const w = setup({ gpus: OWN, vastStatus: 500, state: { instancesSince: T0 - 40 * MIN } });
    await w.run();
    expect(w.state().instancesSince).toBe(T0 - 40 * MIN);
  });

  it('achtet eine Pause höchstens sechs Stunden lang', async () => {
    const state = { instancesSince: T0 - 90 * MIN };
    const paused = setup({ gpus: OWN, state, pause: new Date(T0 + 60 * MIN).toISOString() });
    await paused.run();
    expect(paused.live()).toHaveLength(2);
    const tooLong = setup({ gpus: OWN, state, pause: new Date(T0 + 7 * 60 * MIN).toISOString() });
    await tooLong.run();
    expect(tooLong.live()).toHaveLength(0);
  });

  it('startet für die nächste Flotte mit voller Karenz', async () => {
    const w = setup({ state: { instancesSince: 1, lastContact: 1 } });
    await w.run();
    expect(w.state()).toEqual({ checkedAt: new Date(T0).toISOString(), result: '0 GPUs', fleet: '0 Server' });
  });
});

describe('POST /api/stop', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  it('löscht die GPUs vor den Servern und prüft danach noch einmal auf Nachmieten', async () => {
    const w = world({ gpus: [...OWN, ...FOREIGN], servers: RUNNING, rentsOnServerDelete: { id: 3, label: 'audiomonastry-vast-voice-9' } });
    const res = await w.stop();
    expect(((await res.json()) as { gpus: object }).gpus).toEqual({ deleted: 3, left: 0 });
    expect(w.live()).toEqual(FOREIGN);
    const deletes = w.calls.filter((c) => c.includes('delete'));
    expect(deletes).toEqual(['gpu-delete 1', 'gpu-delete 2', 'server-delete', 'server-delete', 'gpu-delete 3']);
  });
});

describe('GPU-Wächter: Entscheidung und Kontakt', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('untätige App: erst nach Leerlauf plus Karenz, und nie eine frische Flotte', () => {
    const state = decide({ instancesSince: T0 - 1440 * MIN }, { verdict: 'idle', idleMs: IDLE_MS }, T0).next;
    expect(decide(state, { verdict: 'idle', idleMs: IDLE_MS + GRACE_MS - 1 }, T0 + GRACE_MS).doomed).toBe(false);
    expect(decide(state, { verdict: 'idle', idleMs: IDLE_MS + GRACE_MS }, T0 + GRACE_MS).doomed).toBe(true);
    expect(decide({}, { verdict: 'idle', idleMs: 1e12 }, T0).doomed).toBe(false);
  });
  it('kaputte oder zukünftige Zeitstempel schalten den Wächter nicht ab', () => {
    const { next } = decide({ instancesSince: T0 + 1e12, lastContact: 'x' }, null, T0);
    expect(decide(next, null, T0 + GRACE_MS).doomed).toBe(true);
  });
  it('nur eine JSON-Antwort der App zählt als Kontakt; das zweite Token hilft bei vertauschtem ersten', async () => {
    const env = { SCRAPE_TOKEN: 'falsch', STUDIO_ACCESS_TOKEN: 'richtig' };
    const answer = (fn: (headers: Record<string, string>) => Response) => vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { headers: Record<string, string> }) => fn(init.headers)));
    answer((h) => (h['x-studio-token'] === 'richtig' ? Response.json({ verdict: 'active', activityAgeSec: 3 }) : Response.json({}, { status: 401 })));
    expect(await probeApp(env)).toEqual({ verdict: 'active', idleMs: 3000 });
    for (const bad of [new Response('<html>'), new Response('<html>', { status: 403 }), Response.json({ verdict: 'unknown' }), Response.json({}, { status: 503 })]) {
      answer(() => bad.clone());
      expect(await probeApp(env)).toBeNull();
    }
  });
  it('Karenz liegt über dem Kaltstart, Präfix und Feldnamen passen zu den Quellen', () => {
    const policy = JSON.parse(readFileSync('deploy/gpu-provider.json', 'utf8'));
    expect(GRACE_MS).toBeGreaterThan((policy.coldStartTargetMinutes + policy.coldStartGraceMinutes) * MIN);
    expect(readFileSync('scripts/vast-pods.py', 'utf8')).toContain(`PREFIX = '${GPU_LABEL_PREFIX}'`);
    const signalSource = readFileSync('server/idleSignal.ts', 'utf8');
    const body = signalSource.slice(signalSource.indexOf('export function summarizeIdleResult'));
    for (const field of ['verdict:', 'activityAgeSec: seconds(']) expect(body).toContain(field);
    expect(readFileSync('services/portal-worker/wrangler.toml', 'utf8')).toContain('binding = "GPU_GUARD"');
  });
});
