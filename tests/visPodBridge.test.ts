import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import { JpegSplitter, VisPodBridge, sanitizeVisFeatures, type VisTranscoder } from '../server/visPodBridge';
import { registerVisPodRoutes } from '../server/routes/visPodRoutes';
import { VisualFrameHub } from '../server/visualStream';

const TOKEN = 'p'.repeat(40);
const jpeg = (n: number) => Buffer.from([0xff, 0xd8, n, n, 0xff, 0xd9]);

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } });
}

function makeBridge(opts: { base?: string; fetchImpl?: typeof fetch } = {}) {
  const hub = new VisualFrameHub({ maxFps: 1000, now: (() => { let t = 0; return () => (t += 10); })() });
  const written: Uint8Array[] = [];
  let emit: (b: Buffer) => void = () => {};
  const stop = vi.fn();
  const createTranscoder = (onFrame: (b: Buffer) => void): VisTranscoder => {
    emit = onFrame;
    return { write: (c) => { written.push(c); emit(jpeg(written.length)); }, stop };
  };
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = opts.fetchImpl ?? (vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/visual/stream')) return new Response(streamOf([new Uint8Array([0x47, 1]), new Uint8Array([0x47, 2])]));
    return new Response(JSON.stringify({ running: true }), { status: 200 });
  }) as unknown as typeof fetch);
  const bridge = new VisPodBridge({
    hub, baseUrl: () => opts.base ?? 'https://vis.example', token: () => TOKEN, fetchImpl, createTranscoder, timeoutMs: 300,
  });
  return { bridge, hub, calls, written, stop };
}

describe('sanitizeVisFeatures', () => {
  it('keeps known keys, clamps, wraps phases', () => {
    expect(sanitizeVisFeatures({ bass: 2, mid: -1, foo: 1, bpm: 999, beatPhase: 1.25, onset: Number.NaN }))
      .toEqual({ bass: 1, mid: 0, bpm: 300, beatPhase: 0.25 });
    expect(sanitizeVisFeatures({ foo: 1 })).toBeNull();
    expect(sanitizeVisFeatures(null)).toBeNull();
  });
});

describe('JpegSplitter', () => {
  it('splits frames across chunk borders', () => {
    const frames: Buffer[] = [];
    const s = new JpegSplitter((f) => frames.push(f));
    const all = Buffer.concat([Buffer.from([1, 2]), jpeg(1), jpeg(2)]);
    s.push(all.subarray(0, 5));
    s.push(all.subarray(5));
    expect(frames).toEqual([jpeg(1), jpeg(2)]);
  });
});

describe('VisPodBridge', () => {
  it('unconfigured pod never blocks: start returns ok:false without network', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const { bridge } = makeBridge({ base: '', fetchImpl });
    expect(await bridge.start()).toEqual({ ok: false, reason: 'VIS_POD_UNCONFIGURED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(bridge.isActive()).toBe(false);
    expect(bridge.status().state).toBe('unconfigured');
  });

  it('unreachable/hanging pod times out and falls back', async () => {
    const fetchImpl = ((_u: string, init?: RequestInit) => new Promise((_r, rej) => {
      init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
    })) as unknown as typeof fetch;
    const { bridge } = makeBridge({ fetchImpl });
    const t0 = Date.now();
    expect(await bridge.start()).toEqual({ ok: false, reason: 'VIS_POD_TIMEOUT' });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(bridge.isActive()).toBe(false);
  });

  it('starts session with bearer token, pumps MPEG-TS through transcoder into the hub', async () => {
    const { bridge, hub, calls, written } = makeBridge();
    const res = await bridge.start({ fps: 30 });
    expect(res.ok).toBe(true);
    await vi.waitFor(() => expect(written.length).toBe(2));
    expect(calls[0].url).toBe('https://vis.example/visual/session');
    expect((calls[0].init?.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`);
    expect(hub.latest?.contentType).toBe('image/jpeg');
    expect(bridge.status().framesFromPod).toBe(2);
    // Strom endet -> Zustand failed, Browser-Fallback greift wieder.
    await vi.waitFor(() => expect(bridge.isActive()).toBe(false));
    expect(bridge.status().error).toBe('VIS_STREAM_ENDED');
  });

  it('features are dropped while a POST is in flight (no queue) and only sent when running', async () => {
    let release: () => void = () => {};
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/visual/stream')) return new Response(new ReadableStream({}));
      if (url.endsWith('/visual/features')) await new Promise<void>((r) => { release = r; });
      return new Response('{}');
    }) as unknown as typeof fetch;
    const { bridge } = makeBridge({ fetchImpl });
    expect(bridge.pushFeatures({ bass: 1 })).toBe('inactive');
    await bridge.start();
    expect(bridge.pushFeatures({ bass: 0.5 })).toBe('sent');
    expect(bridge.pushFeatures({ bass: 0.6 })).toBe('dropped');
    expect(bridge.pushFeatures({ nope: 1 })).toBe('invalid');
    release();
    await bridge.stop();
  });

  it('control allowlist and stop sends DELETE', async () => {
    const { bridge, calls, stop } = makeBridge();
    expect((await bridge.control('look', { presetId: 'x' })).ok).toBe(false);
    await bridge.start();
    expect((await bridge.control('shell', {})).ok).toBe(false);
    expect((await bridge.control('phase', { phase: 'peak' })).ok).toBe(true);
    await bridge.stop();
    expect(stop).toHaveBeenCalled();
    expect(calls.at(-1)?.init?.method).toBe('DELETE');
    expect(calls.some((c) => c.url.endsWith('/visual/phase'))).toBe(true);
  });
});

describe('visPod routes', () => {
  it('require studio token and never expose the pod token', async () => {
    const { bridge } = makeBridge();
    const app = express();
    registerVisPodRoutes(app, {
      bridge, tokenFromRequest: (r) => String(r.headers['x-studio-token'] ?? ''), safeTokenEqual: (a, b) => a === b,
      studioAccessToken: 'studio', studioAuthOpen: false,
    });
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/api/visual/pod/status`);
      expect(denied.status).toBe(401);
      const ok = await fetch(`http://127.0.0.1:${port}/api/visual/pod/status`, { headers: { 'x-studio-token': 'studio' } });
      const text = await ok.text();
      expect(ok.status).toBe(200);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('vis.example');
      const bad = await fetch(`http://127.0.0.1:${port}/api/visual/pod/control/shell`, {
        method: 'POST', headers: { 'x-studio-token': 'studio', 'content-type': 'application/json' }, body: '{}',
      });
      expect(bad.status).toBe(400);
    } finally {
      server.close();
    }
  });
});
