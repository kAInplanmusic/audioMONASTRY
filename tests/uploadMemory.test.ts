/** Upload-Last: gleichzeitige Uploads teilen sich ein Speicherbudget, statt den Server umzuwerfen. */
process.env.SESSION_SECRET ??= 'test-secret-key-for-tests-only-64charsminimumlength';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { base64JsonBody, MemoryBudget } from '../server/uploadMemory';

const MB = 1024 * 1024;
const tick = () => new Promise((r) => setTimeout(r, 5));

/** Erzeugt eine minimale, gültige WAV-Datei (PCM, 16-bit, 44.1 kHz, mono) mit RIFF/WAVE-Magic-Bytes. */
function makeWavBytes(size: number): Buffer {
  const headerSize = 44;
  const dataSize = size - headerSize;
  if (dataSize < 0) throw new Error('Grösse zu klein für WAV-Header');
  const buf = Buffer.alloc(size);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(size - 8, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(44100, 24);
  buf.writeUInt32LE(88200, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = headerSize; i < size; i += 1) buf[i] = ((i - headerSize) * 17 + 3) % 256;
  return buf;
}

describe('Speicherbudget', () => {
  it('lässt nur so viel gleichzeitig hinein, wie passt – der Reihe nach', async () => {
    const budget = new MemoryBudget(100);
    const order: string[] = [];
    const a = await budget.acquire(60);
    const b = budget.acquire(60).then((r) => { order.push('b'); return r; });
    const c = budget.acquire(10).then((r) => { order.push('c'); return r; });
    await tick();
    expect(order).toEqual([]);
    a(); a();
    (await b)(); (await c)();
    expect(order).toEqual(['b', 'c']);
  });

  it('ein einzelner Upload über dem Budget läuft allein', async () => {
    const budget = new MemoryBudget(100);
    const big = await budget.acquire(500);
    let small = false;
    const next = budget.acquire(1).then((r) => { small = true; return r; });
    await tick();
    expect(small).toBe(false);
    big();
    (await next)();
  });

  it('wer beim Warten abbricht, macht die Reihe frei', async () => {
    const budget = new MemoryBudget(100);
    const a = await budget.acquire(60);
    const gone = new AbortController();
    const b = budget.acquire(100, gone.signal);
    const c = budget.acquire(40);
    gone.abort();
    await expect(b).rejects.toThrow();
    (await c)(); a();
    (await budget.acquire(100))();
  });
});

it('der Analyse-Körper ist genau das JSON von vorher', () => {
  for (const size of [0, 1, 2, 3, 1000, 3 * 256 * 1024 + 1]) {
    const data = Buffer.from(Array.from({ length: size }, (_, i) => (i * 31) & 255));
    expect(Buffer.from(base64JsonBody(data)).toString('latin1') === JSON.stringify({ data: data.toString('base64') }), String(size)).toBe(true);
  }
});

describe('echte Route', () => {
  let server: http.Server;
  let player: http.Server;
  let base = '';
  let dir = '';
  let open = 0;
  let peak = 0;
  const saved = { ...process.env };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'upload-last-'));
    player = http.createServer((req, res) => {
      open += 1; peak = Math.max(peak, open);
      req.resume();
      req.on('end', () => setTimeout(() => { open -= 1; res.setHeader('content-type', 'application/json'); res.end('{"lufs":-14}'); }, 150));
    });
    await new Promise<void>((r) => player.listen(0, '127.0.0.1', r));
    for (const k of Object.keys(process.env)) if (/^(CFR2|R2_|RPS3|AWS_|SUPABASE)/.test(k)) delete process.env[k];
    Object.assign(process.env, { NODE_ENV: 'test', AUDIOMONASTRY_DEV_NO_AUTH: '1', AUDIOMONASTRY_MEDIA_DIR: dir, UPLOAD_CHUNK_DIR: path.join(dir, 'chunks'), MASTER_PLAYER_URL: `http://127.0.0.1:${(player.address() as AddressInfo).port}`, API_EXPENSIVE_RATE_LIMIT_MAX: '500' });
    delete process.env.STUDIO_ACCESS_TOKEN;
    const { app } = await import('../server');
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    for (const s of [server, player]) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); }
    process.env = saved;
    await rm(dir, { recursive: true, force: true });
  });

  it('zwölf gleichzeitige 32-MB-Uploads: alle kommen an, nie mehr als 256 MB zugleich', async () => {
    const audio = makeWavBytes(32 * MB);
    const codes = await Promise.all(Array.from({ length: 12 }, async (_, i) => {
      const form = new FormData();
      form.append('file', new Blob([audio], { type: 'audio/wav' }), `last-${i}.wav`);
      const res = await fetch(`${base}/api/upload/sample`, { method: 'POST', body: form });
      await res.arrayBuffer();
      return res.status;
    }));
    expect(codes).toEqual(Array(12).fill(200));
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  }, 60_000);
});
