/**
 * AM-23 · Erzeugtes Audio über die echten Server-Routen: Abbruch, Fehler, große Uploads.
 *
 * Der Flotten-Anbieter ist ein Fixture im echten Router; alles andere (Express,
 * Multipart-Parser, Zähler der Stem-Warteschlange) ist der Produktivweg.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.NODE_ENV = 'test';
process.env.STUDIO_ACCESS_TOKEN = '';
process.env.API_RATE_LIMIT_MAX = '10000';
process.env.API_EXPENSIVE_RATE_LIMIT_MAX = '10000';
process.env.STEM_MAX_UPLOAD_MB = '1';
process.env.UPLOAD_MAX_MB = '1';
for (const k of ['VOICE_AI_RUNTIME_URL', 'SONG_AI_ACE_STEP_URL', 'SONG_AI_DIFF_RHYTHM_URL', 'AI_FLEET_MODE']) delete process.env[k];

const { aiOrchestrator } = await import('../src/core/ai/orchestrator/aiOrchestrator');
const { getStemActiveJobs } = await import('../server/routes/stemRoutes');
const { app } = await import('../server');

type RoleCall = { task: string; signal?: AbortSignal };
const calls: RoleCall[] = [];
aiOrchestrator.providers.register({
  id: 'vast-voiceGen',
  available: true,
  canRun: (task) => ['tts', 'sing', 'song', 'audio.generate'].includes(task),
  estimateCostUsd: () => 0,
  // Wie ein echter Pod-Auftrag: läuft, bis das Abbruchsignal kommt.
  run: (task, _model, _input, signal) => new Promise((_resolve, reject) => {
    calls.push({ task, signal });
    signal?.addEventListener('abort', () => reject(new Error('Auftrag abgebrochen')), { once: true });
  }),
});

let server: http.Server;
let stemAi: http.Server;
let base = '';
let runtimeCalls = 0;

const listen = (s: http.Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)));
const until = async (ok: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  return ok();
};

beforeAll(async () => {
  stemAi = http.createServer((req, res) => { runtimeCalls += 1; req.resume(); req.on('end', () => res.writeHead(500).end('{"error":"x"}')); });
  process.env.STEM_AI_URL = await listen(stemAi);
  process.env.ENABLE_STEMS = '1';
  server = http.createServer(app);
  base = await listen(server);
}, 60_000);

afterEach(() => { calls.length = 0; runtimeCalls = 0; delete process.env.VOICE_AI_RUNTIME_URL; });

afterAll(async () => {
  delete process.env.ENABLE_STEMS;
  delete process.env.STEM_AI_URL;
  for (const s of [server, stemAi]) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
});

describe('Abbruch im Browser beendet den Auftrag auf dem Pod', () => {
  it.each([
    ['/api/voice/tts', 'tts', { text: 'Hallo' }],
    ['/api/voice/sing', 'sing', { text: 'Hallo' }],
    ['/api/voice/song', 'song', { prompt: 'Techno' }],
    ['/api/song/generate', 'song', { prompt: 'Techno' }],
    ['/api/sound/generate', 'audio.generate', { kind: 'bass', prompt: 'tief' }],
  ])('%s', async (path, task, body) => {
    // Ein fester Rückfallweg ist da: nach einem Abbruch darf er nicht noch einmal rechnen.
    process.env.VOICE_AI_RUNTIME_URL = process.env.STEM_AI_URL;
    const abort = new AbortController();
    const request = fetch(`${base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: abort.signal,
    }).catch((e: Error) => e.name);
    expect(await until(() => calls.length === 1)).toBe(true);
    expect(calls[0].task).toBe(task);
    expect(calls[0].signal?.aborted).toBe(false);
    abort.abort();
    expect(await request).toBe('AbortError');
    expect(await until(() => calls[0].signal?.aborted === true)).toBe(true);
    await new Promise((r) => setTimeout(r, 80));
    expect(runtimeCalls).toBe(0);
  });
});

/** Multipart-Upload von Hand, damit er mittendrin abreißen kann. */
function startUpload(path: string, declaredBytes: number) {
  const head = '--X\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n';
  const req = http.request(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'multipart/form-data; boundary=X', 'Content-Length': String(declaredBytes) },
  });
  req.on('error', () => { /* Abriss ist gewollt */ });
  req.write(head);
  req.write(Buffer.alloc(64 * 1024));
  return req;
}

describe('Uploads', () => {
  // STEM_MAX_JOBS ist 2: zwei Abrisse sperrten stemMONK vorher bis zum Neustart (429).
  it('ein abgerissener Stem-Upload gibt seinen Platz in der Warteschlange frei', async () => {
    const uploads = Array.from({ length: 2 }, () => startUpload('/api/separate-stems', 900_000));
    expect(await until(() => getStemActiveJobs() === 2)).toBe(true);
    for (const u of uploads) u.destroy();
    expect(await until(() => getStemActiveJobs() === 0)).toBe(true);
  });

  it.each(['/api/separate-stems', '/api/upload/sample'])('%s: zu große Datei → 413 mit lesbarer Meldung', async (path) => {
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(3 * 1024 * 1024)], { type: 'audio/wav' }), 'gross.wav');
    const res = await fetch(`${base}${path}`, { method: 'POST', body: fd });
    expect(res.status).toBe(413);
    const body = await res.json() as { message?: string };
    expect(body.message).toMatch(/max\. 1 MB/);
    expect(getStemActiveJobs()).toBe(0);
  });
});
