/**
 * Angriffsprobe gegen eine laufende Instanz (nur 127.0.0.1): alle Routen unter `/api/ai`.
 *
 * Ergänzt aiSecurityPenTest um: die vollständige Routenliste ohne Anmeldung, die signierte
 * Anmeldung gegen eine fremde Kennung, kaputte/übergroße Eingaben je Route, SSRF über die
 * Clip-Adressen, Umgehen des Limits und Geheimnisse in Fehlertexten.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { signStudioSession } from '../src/core/session/studioSession';

const TOKEN = 'angriff-master-token-0123456789abcdef';
const SECRET = 'angriff-session-secret-0123456789abcdef';
const MARK = 'GEHEIM-4711';
process.env.NODE_ENV = 'test';
process.env.STUDIO_ACCESS_TOKEN = TOKEN;
process.env.SESSION_SECRET = SECRET;
process.env.API_RATE_LIMIT_MAX = '400';
process.env.API_EXPENSIVE_RATE_LIMIT_MAX = '400';
process.env.AI_AGENT_RATE_LIMIT_MAX = '400';
process.env.AI_TIMEOUT_MS = '3000';
process.env.AI_POD_TOKEN = `${MARK}-pod`;
process.env.HF_TOKEN = `${MARK}-hf`;
for (const k of ['AI_FLEET_MODE', 'VOICE_AI_RUNTIME_URL', 'CSP_CONNECT_SRC']) delete process.env[k];

let app: import('express').Express;
let server: http.Server;
let sentinel: http.Server;
let base = '';
let inside = '';
let hits = 0;

const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const auth = { 'x-studio-token': TOKEN, 'Content-Type': 'application/json' };
const login = async (sub: string) => ({ cookie: `studio=${encodeURIComponent(await signStudioSession(SECRET, { sub, ttlS: 600 }))}`, 'Content-Type': 'application/json' });

/** Alle registrierten Routen unter `/api/ai` – neue Routen sind automatisch mit dabei. */
function aiRoutes(): { method: string; path: string }[] {
  type Layer = { route?: { path: string; methods: Record<string, boolean> } };
  const router = (app as unknown as { router?: { stack: Layer[] }; _router?: { stack: Layer[] } });
  const stack = (router._router ?? router.router)!.stack;
  return stack.flatMap((l) => (l.route && String(l.route.path).startsWith('/api/ai')
    ? Object.keys(l.route.methods).map((m) => ({ method: m.toUpperCase(), path: String(l.route!.path).replace(/:\w+/g, 'x') }))
    : []));
}

beforeAll(async () => {
  sentinel = http.createServer((_req, res) => { hits += 1; res.writeHead(200, { 'Content-Type': 'video/mp4' }).end('intern'); });
  inside = await listen(sentinel);
  ({ app } = await import('../server'));
  server = http.createServer(app);
  base = await listen(server);
}, 60_000);
afterAll(async () => {
  for (const k of ['STUDIO_ACCESS_TOKEN', 'SESSION_SECRET', 'AI_POD_TOKEN']) delete process.env[k];
  for (const s of [server, sentinel]) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
});

describe('ohne Anmeldung', () => {
  it('jede Route antwortet 401 (Ausnahme: die öffentlichen Bilddateien)', async () => {
    const routes = aiRoutes();
    expect(routes.length).toBeGreaterThan(35);
    for (const { method, path } of routes) {
      if (path.startsWith('/api/ai/vision/artifact/')) continue;
      const res = await fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json', 'x-session-id': 'dj' }, ...(method === 'GET' ? {} : { body: '{}' }) });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('gefälschte Anmeldungen: falsche Signatur, abgelaufen, fremde Kennung eingesetzt', async () => {
    const good = await signStudioSession(SECRET, { sub: 'anna', ttlS: 600 });
    const parts = good.split('.');
    const swapped = [parts[0], parts[1], 'dj', parts[3]].join('.');
    const expired = await signStudioSession(SECRET, { sub: 'anna', ttlS: 60, nowSec: 1_000_000 });
    const foreign = await signStudioSession('anderes-geheimnis', { sub: 'anna', ttlS: 600 });
    for (const token of [swapped, expired, foreign, `${good}0`, 'v1.', 'v1.9999999999.dj.']) {
      expect((await fetch(`${base}/api/ai/models`, { headers: { cookie: `studio=${token}` } })).status, token.slice(0, 20)).toBe(401);
    }
    expect((await fetch(`${base}/api/ai/models`, { headers: { cookie: `studio=${good}` } })).status).toBe(200);
  });
});

describe('falsche Rolle', () => {
  it('Worker-Meldungen (Guthaben, Pod-Adressen) gehen nicht mit Studio-Anmeldung', async () => {
    const headers = await login('anna');
    for (const [path, body] of [['/api/ai/fleet/worker-report', { creditUsd: 999 }], ['/api/ai/fleet/pod-endpoints', { payload: '{"roles":{}}' }]] as const) {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      expect([401, 403, 503], path).toContain(res.status);
    }
  });

  it('wer angemeldet ist, kann sich nicht per Kopfzeile als Halter ausgeben', async () => {
    const { noteVerifiedSession, requesterOf } = await import('../server/requestIdentity');
    const req = { headers: { 'x-session-id': 'dj' } };
    expect(requesterOf(req)).toBe('dj');
    noteVerifiedSession(req, 'anna');
    expect(requesterOf(req)).toBe('anna');
  });

  it('Visuals-Routen nehmen die Namens-Anmeldung an und lehnen nur Nicht-Halter ab', async () => {
    const headers = await login('anna');
    expect((await fetch(`${base}/api/visual/status`, { headers })).status).toBe(200);
    expect((await fetch(`${base}/api/visual/pod/status`, { headers })).status).toBe(200);
    const res = await fetch(`${base}/api/visual/pod/stop`, { method: 'POST', headers: { ...headers, 'x-session-id': 'dj' } });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ reason: 'VIS_NOT_MIXER_HOLDER' });
  });
});

describe('kaputte und übergroße Eingaben', () => {
  // Beendet die Sitzung bzw. schaltet die Flotte: eigene Prüfungen, hier nicht mit Müll beschießen.
  const SKIP = new Set(['/api/ai/session/shutdown', '/api/ai/fleet/wake', '/api/ai/fleet/sleep']);

  it('keine Route stürzt ab, verrät Interna oder ein Geheimnis', async () => {
    const bodies = ['{', '[]', 'null', '"x"', '{"prompt":{"$ne":1},"task":[],"model":5,"input":"x","clips":[{}],"role":{},"mode":[]}', `{"prompt":"${'A'.repeat(200_000)}","task":"${'B'.repeat(200_000)}"}`];
    for (const { method, path } of aiRoutes()) {
      if (method === 'GET' || SKIP.has(path)) continue;
      for (const body of bodies) {
        const res = await fetch(`${base}${path}`, { method, headers: auth, body });
        const text = await res.text();
        const label = `${path} ← ${body.slice(0, 40)}`;
        expect(res.status, label).not.toBe(500);
        expect(text, label).not.toContain(MARK);
        expect(text, label).not.toMatch(/node_modules|\n\s+at |\/server\/routes\//);
      }
    }
  }, 60_000);

  it('2 MB JSON → 413', async () => {
    const res = await fetch(`${base}/api/ai/complete`, { method: 'POST', headers: auth, body: JSON.stringify({ prompt: 'A'.repeat(2 * 1024 * 1024) }) });
    expect(res.status).toBe(413);
  });
});

describe('SSRF über Clip-Adressen', () => {
  it('interne Ziele werden nie angefragt, auch nicht in anderer Schreibweise', async () => {
    const port = new URL(inside).port;
    const urls = [`${inside}/geheim`, `http://localhost:${port}/`, `http://[::1]:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://2130706433:${port}/`, `http://0x7f.1:${port}/`, `http://127.0.0.1.:${port}/`, 'http://169.254.169.254/latest/meta-data/', 'http://redis:6379/', 'https://fremd.example/clip.mp4', 'file:///etc/passwd'];
    for (const url of urls) {
      const res = await fetch(`${base}/api/ai/vision/show/merge`, { method: 'POST', headers: auth, body: JSON.stringify({ clips: [{ url }] }) });
      expect(res.status, url).toBe(400);
      expect(await res.json(), url).toMatchObject({ code: 'BAD_SOURCE', message: 'Clip nicht ladbar' });
    }
    expect(hits).toBe(0);
  });

  it('eine Weiterleitung nach innen wird nicht verfolgt', async () => {
    const { loadMergeSource } = await import('../server/visionShow');
    const seen: string[] = [];
    const fetchImpl = (async (u: string, init: RequestInit) => {
      seen.push(u);
      expect(init.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { location: `${inside}/geheim` } });
    }) as unknown as typeof fetch;
    await expect(loadMergeSource({ url: 'https://media.example.org/a.mp4' }, 0, { fetchImpl, allowedHosts: ['media.example.org'] })).rejects.toMatchObject({ code: 'BAD_SOURCE' });
    expect(seen).toEqual(['https://media.example.org/a.mp4']);
  });
});

describe('Fehlertexte des Anbieters bleiben auf dem Server', () => {
  it('Zweitmeinung, DAW-Befehle, Auftragsliste und Werkzeuge nennen nur den Grund', async () => {
    const { aiOrchestrator } = await import('../src/core/ai/orchestrator/aiOrchestrator');
    const { AiProviderError } = await import('../src/core/ai/orchestrator/types');
    const { llmRouter } = await import('../src/core/ai/LlmRouter');
    const leak = `HTTP 500: {"trace":"${MARK}","url":"https://10.0.0.7:18001/infer"}`;
    aiOrchestrator.providers.register({
      id: 'vast-voiceGen', available: true, canRun: (t) => t === 'audio.transcribe', estimateCostUsd: () => 0,
      run: async () => { throw new AiProviderError('vast-voiceGen', 'HTTP_500', leak, false); },
    });
    const post = async (path: string, body: unknown) => (await fetch(`${base}${path}`, { method: 'POST', headers: auth, body: JSON.stringify(body) })).text();
    const first = await post('/api/ai/orchestrate', { task: 'audio.transcribe', model: 'whisper-large-v3', input: {} });
    const jobs = await (await fetch(`${base}/api/ai/jobs`, { headers: auth })).text();
    expect(jobs).toContain('HTTP 500');
    const complete = llmRouter.complete.bind(llmRouter);
    llmRouter.complete = async () => { throw new Error(leak); };
    const executor = await post('/api/ai/executor', { task: 'Tempo auf 130' });
    llmRouter.complete = complete;
    expect(executor).toContain('HTTP 500');
    const providers = (llmRouter as unknown as { providers: Map<string, unknown> }).providers;
    const before = providers.get('vast-local');
    providers.set('vast-local', { id: 'vast-local', available: true, complete: async () => { throw new Error(leak); } });
    const second = await post('/api/ai/second-opinion', { prompt: 'x' });
    providers.set('vast-local', before);
    expect(second).toContain('HTTP 500');
    for (const text of [first, jobs, executor, second]) {
      expect(text).not.toContain(MARK);
      expect(text).not.toContain('10.0.0.7');
    }
  });
});

describe('Limit', () => {
  it('ein angehängter Suchtext hebt das Limit nicht auf', async () => {
    const headers = await login('eilig');
    const statuses = new Set<number>();
    for (const extra of ['?x=/api/upload/chunk', '?x=/api/ai/agent/runs', '?x=/api/ai/vision/bank/']) {
      let limited = false;
      for (let i = 0; i < 420 && !limited; i += 20) {
        const batch = await Promise.all(Array.from({ length: 20 }, () => fetch(`${base}/api/ai/models${extra}`, { headers }).then((r) => { void r.arrayBuffer(); return r.status; })));
        batch.forEach((s) => statuses.add(s));
        limited = batch.includes(429);
      }
      expect(limited, extra).toBe(true);
    }
    expect([...statuses].every((s) => s === 200 || s === 429)).toBe(true);
  }, 60_000);
});
