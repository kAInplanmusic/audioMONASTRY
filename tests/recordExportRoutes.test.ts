/**
 * TODO J1 · recordMONK-FLAC-Export (POST /api/record/export-flac)
 * Auth über die echte /api-Studio-Middleware (server.ts), Größenlimit und
 * Konvertierung. Ohne ffmpeg im Testsystem wird die Spawn-Schicht ersetzt –
 * kein Skip.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import {
  buildFlacArgs,
  parseWavInfo,
  registerRecordExportRoutes,
  RECORD_FLAC_ROUTE,
  type SpawnFn,
} from '../server/routes/recordExportRoutes';
import { encodeWav } from '../src/utils/wavEncode';

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((r) => server!.close(() => r()));
  server = null;
  delete process.env.STUDIO_ACCESS_TOKEN;
  delete process.env.AUDIOMONASTRY_NO_AUTOSTART;
});

function listen(app: express.Express): string {
  server = app.listen(0);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function wav24(): Promise<Buffer> {
  const n = 4800;
  const ch = new Float32Array(n);
  for (let i = 0; i < n; i++) ch[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  return Buffer.from(await encodeWav([ch, ch], 48000, { format: 'pcm24' }).arrayBuffer());
}

function hasFfmpeg(): boolean {
  try {
    execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-version'], { stdio: 'ignore', timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

/** Ersatz für child_process.spawn: echot "fLaC" + Eingabelänge. */
function fakeSpawn(calls: Array<{ bin: string; args: string[]; opts: unknown }>): SpawnFn {
  return ((bin: string, args: string[], opts: unknown) => {
    calls.push({ bin, args, opts });
    const proc = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => void };
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => undefined;
    let len = 0;
    proc.stdin.on('data', (c: Buffer) => { len += c.length; });
    proc.stdin.on('end', () => {
      proc.stdout.end(Buffer.concat([Buffer.from('fLaC'), Buffer.from(String(len))]));
      setImmediate(() => proc.emit('close', 0));
    });
    return proc;
  }) as unknown as SpawnFn;
}

describe('J1 · FLAC-Export-Route', () => {
  it('ohne Studio-Token → 401 (echte /api-Auth)', async () => {
    process.env.VITEST = 'true';
    process.env.NODE_ENV = 'test';
    process.env.AUDIOMONASTRY_NO_AUTOSTART = '1';
    process.env.STUDIO_ACCESS_TOKEN = 'test-studio-token';
    vi.resetModules();
    const mod = await import('../server');
    const base = listen(mod.app);
    const res = await fetch(`${base}${RECORD_FLAC_ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: await wav24(),
    });
    expect(res.status).toBe(401);
    const bad = await fetch(`${base}${RECORD_FLAC_ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav', 'x-studio-token': 'falsch' },
      body: await wav24(),
    });
    expect(bad.status).toBe(401);
  }, 60_000);

  it('zu großer Body → 413, kein ffmpeg-Start', async () => {
    const calls: Array<{ bin: string; args: string[]; opts: unknown }> = [];
    const app = express();
    registerRecordExportRoutes(app, { maxBytes: 1024, spawn: fakeSpawn(calls) });
    const base = listen(app);
    const res = await fetch(`${base}${RECORD_FLAC_ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: await wav24(),
    });
    expect(res.status).toBe(413);
    expect(calls).toHaveLength(0);
  });

  it('kein WAV → 400', async () => {
    const app = express();
    registerRecordExportRoutes(app, { spawn: fakeSpawn([]) });
    const base = listen(app);
    const res = await fetch(`${base}${RECORD_FLAC_ROUTE}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('not a wav file at all'),
    });
    expect(res.status).toBe(400);
  });

  it('kleines 24-Bit-WAV → FLAC (24 Bit), Argument-Array ohne Shell', async () => {
    const input = await wav24();
    const info = parseWavInfo(input)!;
    expect(info.bitsPerSample).toBe(24);
    const args = buildFlacArgs(info);
    expect(args).toEqual(expect.arrayContaining(['-bits_per_raw_sample', '24', 'pipe:0', 'pipe:1']));
    expect(buildFlacArgs({ ...info, bitsPerSample: 16 })).not.toContain('-bits_per_raw_sample');

    const real = hasFfmpeg();
    const calls: Array<{ bin: string; args: string[]; opts: unknown }> = [];
    const app = express();
    registerRecordExportRoutes(app, real ? {} : { spawn: fakeSpawn(calls) });
    const base = listen(app);
    const res = await fetch(`${base}${RECORD_FLAC_ROUTE}?name=${encodeURIComponent('../My Take')}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: input,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('audio/flac');
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="My-Take.flac"');
    const out = Buffer.from(await res.arrayBuffer());
    expect(out.toString('ascii', 0, 4)).toBe('fLaC');
    if (real) {
      // STREAMINFO: Bits pro Sample (5 Bit, minus 1) ab Byte 8+12 des Blocks.
      const si = out.subarray(8);
      const bps = (((si[12] & 0x01) << 4) | (si[13] >> 4)) + 1;
      expect(bps).toBe(24);
      expect(out.length).toBeLessThan(input.length);
    } else {
      expect(calls).toHaveLength(1);
      expect(calls[0].args).toEqual(args);
      expect(calls[0].opts).toMatchObject({ shell: false });
      expect(out.toString('ascii', 4)).toBe(String(input.length));
    }
  });
});
