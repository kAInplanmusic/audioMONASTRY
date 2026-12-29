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

function makeBridge(opts: { base?: string; fetchImpl?: typeof fetch; now?: () => number; onActivity?: () => void } = {}) {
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
    hub, onActivity: opts.onActivity, baseUrl: () => opts.base ?? 'https://vis.example', token: () => TOKEN, fetchImpl, createTranscoder, timeoutMs: 300, now: opts.now,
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
  it('meldet laufende Visuals als Rollennutzung (sonst stoppt der Worker den Pod mitten in der Show)', async () => {
    const onActivity = vi.fn();
    const { bridge } = makeBridge({ onActivity });
    expect((await bridge.control('scene', { id: 'x' })).ok).toBe(false);
    expect(onActivity).not.toHaveBeenCalled();
    await bridge.start();
    await vi.waitFor(() => expect(bridge.status().framesFromPod).toBeGreaterThan(0));
    expect(onActivity.mock.calls.length).toBe(1 + Number(bridge.status().framesFromPod));
  });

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

  it('Start mit Clips: Browser liefert bis dahin weiter, längeres Zeitlimit, bei Ablehnung ohne Clips', async () => {
    let answer: (r: Response) => void = () => {};
    const bodies: Array<{ scenes: unknown[] }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (url.endsWith('/visual/stream')) return new Response(new ReadableStream({}));
      if (url.endsWith('/visual/session') && init?.method === 'POST') {
        bodies.push(JSON.parse(String(init.body)));
        if (bodies.length === 1) return new Promise<Response>((r) => { answer = r; });
      }
      return new Response('{"running":true,"loadedScenes":0,"skippedScenes":0}');
    }) as unknown as typeof fetch;
    const { bridge } = makeBridge({ fetchImpl });
    const pending = bridge.start({ scenes: [{ id: 'a' }] });
    await new Promise((r) => setTimeout(r, 450)); // über dem normalen Zeitlimit (300 ms)
    expect(bridge.status().state).toBe('starting');
    expect(bridge.isActive()).toBe(false);
    answer(new Response('{}', { status: 503 }));
    expect((await pending).ok).toBe(true);
    expect(bodies.map((b) => b.scenes)).toEqual([[{ id: 'a' }], []]);
    expect(bridge.isActive()).toBe(true);
    await bridge.stop();
  });

  it('Stop während des Starts gewinnt: der Pod wird beendet, die späte Antwort startet nichts', async () => {
    let answer: (r: Response) => void = () => {};
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
      return init?.method === 'POST' ? new Promise<Response>((r) => { answer = r; }) : new Response('{}');
    }) as unknown as typeof fetch;
    const { bridge } = makeBridge({ fetchImpl });
    const pending = bridge.start({ scenes: [{ id: 'a' }] });
    await bridge.stop();
    answer(new Response('{"running":true,"loadedScenes":1}'));
    expect(await pending).toEqual({ ok: false, reason: 'VIS_POD_SUPERSEDED' });
    expect(bridge.status().state).toBe('idle');
    expect(seen).toEqual(['POST /visual/session', 'DELETE /visual/session']);
  });

  it('features: bounded POSTs in flight (no queue), only sent when running', async () => {
    const release: Array<() => void> = [];
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith('/visual/stream')) return new Response(new ReadableStream({}));
      if (url.endsWith('/visual/features')) await new Promise<void>((r) => { release.push(r); });
      return new Response('{}');
    }) as unknown as typeof fetch;
    let t = 1000;
    const { bridge } = makeBridge({ fetchImpl, now: () => t });
    expect(bridge.pushFeatures({ bass: 1 })).toBe('inactive');
    await bridge.start();
    expect(bridge.pushFeatures({ bass: 0.5 })).toBe('sent');
    expect(bridge.pushFeatures({ bass: 0.6 })).toBe('dropped'); // über 60 Hz
    for (let i = 0; i < 7; i += 1) { t += 33; expect(bridge.pushFeatures({ bass: 0.5 })).toBe('sent'); }
    t += 33;
    expect(bridge.pushFeatures({ bass: 0.5 })).toBe('dropped'); // acht offen
    release.shift()!();
    await vi.waitFor(() => { t += 33; expect(bridge.pushFeatures({ bass: 0.5 })).toBe('sent'); });
    expect(bridge.pushFeatures({ nope: 1 })).toBe('invalid');
    release.forEach((r) => r());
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
      studioAccessToken: 'studio', studioAuthOpen: false, mixerHolder: () => 'dj',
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
        method: 'POST', headers: { 'x-studio-token': 'studio', 'x-session-id': 'dj', 'content-type': 'application/json' }, body: '{}',
      });
      expect(bad.status).toBe(400);
    } finally {
      server.close();
    }
  });
});

describe('visPod routes: nur der mixerMONK-Halter', () => {
  async function withApp(fn: (base: string, saved: unknown[], calls: Array<{ url: string; init?: RequestInit }>) => Promise<void>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    // Der Strom bleibt offen wie beim echten Pod, sonst gilt die Sitzung als beendet.
    const { bridge } = makeBridge({ fetchImpl: (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return url.endsWith('/visual/stream') ? new Response(new ReadableStream()) : new Response('{"running":true,"loadedScenes":1,"skippedScenes":0}');
    }) as unknown as typeof fetch });
    const saved: unknown[] = [];
    let store = { effects: 'auto' as const, phase: null as string | null };
    const app = express();
    registerVisPodRoutes(app, {
      bridge, tokenFromRequest: () => 'studio', safeTokenEqual: (a, b) => a === b, studioAccessToken: 'studio', studioAuthOpen: false,
      mixerHolder: () => 'dj',
      scenes: () => [{ id: 'm01a', label: 'Bank', kind: 'clip', src: 'https://bank.example/m01a.mp4?X-Amz-Signature=s1', durationS: 30, mood: 'cool', energy: 'hart' }],
      loadControls: () => store,
      saveControls: (c) => { saved.push(c); store = c as typeof store; },
    });
    const server = app.listen(0);
    try { await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`, saved, calls); } finally { await bridge.stop(); server.close(); }
  }
  const post = (url: string, user: string, body: unknown = {}) => fetch(url, {
    method: 'POST', headers: { 'x-session-id': user, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('Fremdnutzer und Anfragen ohne Kennung bekommen 403 auf allen mutierenden Routen', async () => {
    await withApp(async (base, saved) => {
      for (const path of ['start', 'stop', 'features', 'control/phase', 'control/effects']) {
        expect((await post(`${base}/api/visual/pod/${path}`, 'guest', { bass: 1, phase: 'peak', effects: 'off' })).status).toBe(403);
        expect((await post(`${base}/api/visual/pod/${path}`, '', { bass: 1 })).status).toBe(403);
      }
      expect(saved).toEqual([]);
      const st = await (await fetch(`${base}/api/visual/pod/status`, { headers: { 'x-session-id': 'guest' } })).json();
      expect(st.isHolder).toBe(false);
    });
  });

  it('Trackdaten kommen bereinigt am Pod an (beim Start und beim Titelwechsel), werden aber nicht gespeichert', async () => {
    await withApp(async (base, saved, calls) => {
      const sent = (path: string) => calls.filter((c) => c.url.endsWith(path)).map((c) => JSON.parse(String(c.init?.body)));
      const logoSrc = 'data:image/webp;base64,AAAA';
      expect((await post(`${base}/api/visual/pod/start`, 'dj', { track: { title: 'Eins', logoSrc } })).status).toBe(200);
      expect(sent('/visual/session')[0].track).toEqual({ title: 'Eins', logoSrc });
      const raw = { artist: ' A\n', title: 'Zwei', key: '8A', logoSrc: 'http://fremd.example/x.png', cmd: 'x' };
      expect((await post(`${base}/api/visual/pod/control/track`, 'dj', raw)).status).toBe(200);
      expect((await post(`${base}/api/visual/pod/control/track`, 'dj', {})).status).toBe(200);
      expect(sent('/visual/track')).toEqual([{ artist: 'A', title: 'Zwei', key: '8A' }, {}]);
      expect((await post(`${base}/api/visual/pod/control/track`, 'guest', raw)).status).toBe(403);
      expect(saved.every((c) => !JSON.stringify(c).includes('Zwei'))).toBe(true);
    });
  });

  it('Szenenliste kommt nur vom Server; der Browser erfährt die Clip-IDs, aber keine Lese-URL', async () => {
    await withApp(async (base, _saved, calls) => {
      const res = await post(`${base}/api/visual/pod/start`, 'dj', { scenes: [{ kind: 'clip', src: 'https://fremd.example/x.mp4' }] });
      const sent = JSON.parse(String(calls.find((c) => c.url.endsWith('/visual/session'))?.init?.body)) as { scenes: Array<{ src: string }> };
      expect(sent.scenes.map((s) => s.src)).toEqual(['https://bank.example/m01a.mp4?X-Amz-Signature=s1']);
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ ok: true, clips: ['m01a'] });
      expect(text).not.toContain('Signature');
    });
  });

  it('Regie: geprüfte Effektliste und Look kommen am Pod an, werden aber nicht zur Startvorgabe', async () => {
    await withApp(async (base, saved, calls) => {
      const sent = (path: string) => calls.filter((c) => c.url.endsWith(path)).map((c) => JSON.parse(String(c.init?.body)));
      await post(`${base}/api/visual/pod/start`, 'dj');
      const effects = [{ id: 'kaleido', amount: 0.6 }, { id: 'bloom', amount: 0.4 }];
      expect((await post(`${base}/api/visual/pod/control/effects`, 'dj', { effects, cmd: 'x' })).status).toBe(200);
      expect(sent('/visual/effects')).toEqual([{ effects }]);
      expect((await post(`${base}/api/visual/pod/control/effects`, 'dj', { effects: [{ id: 'nope', amount: 1 }] })).status).toBe(400);
      expect((await post(`${base}/api/visual/pod/control/effects`, 'guest', { effects })).status).toBe(403);
      expect((await post(`${base}/api/visual/pod/control/effects`, 'dj', { effects: 'off', transient: true })).status).toBe(200);
      expect((await post(`${base}/api/visual/pod/control/look`, 'dj', { presetId: 'psy', show: { fadeS: 1 } })).status).toBe(200);
      expect(sent('/visual/look')).toEqual([{ presetId: 'psy', show: { fadeS: 1 } }]);
      expect(saved).toEqual([]);
    });
  });

  it('Modellvorschlag der Regie nur für den Halter; ohne Modellweg ehrlich ok:false', async () => {
    await withApp(async (base) => {
      expect((await post(`${base}/api/visual/director`, 'guest', {})).status).toBe(403);
      const res = await post(`${base}/api/visual/director`, 'dj', {});
      expect([res.status, await res.json()]).toEqual([200, { ok: false, reason: 'MODEL_NOT_RUNNING' }]);
    });
  });

  it('Halter speichert Effekt/Phase als Session-State, auch wenn der Pod nicht läuft; ungültige Phase 400', async () => {
    await withApp(async (base, saved) => {
      const res = await post(`${base}/api/visual/pod/control/phase`, 'dj', { phase: 'peak' });
      expect(res.status).toBe(200);
      expect((await res.json()).controls).toEqual({ effects: 'auto', phase: 'peak' });
      expect((await post(`${base}/api/visual/pod/control/effects`, 'dj', { effects: 'off' })).status).toBe(200);
      expect(saved.at(-1)).toEqual({ effects: 'off', phase: 'peak' });
      expect((await post(`${base}/api/visual/pod/control/phase`, 'dj', { phase: 'nope' })).status).toBe(400);
      const st = await (await fetch(`${base}/api/visual/pod/status`, { headers: { 'x-session-id': 'dj' } })).json();
      expect(st.isHolder).toBe(true);
      expect(st.controls).toEqual({ effects: 'off', phase: 'peak' });
    });
  });
});

describe('Bildrate des Pods', () => {
  it('Hub übernimmt die Pod-fps (Grenze 30) und stellt nach Stop die Vorgabe wieder her', async () => {
    const { bridge, hub } = makeBridge();
    const before = hub.status().maxFps;
    await bridge.start({ fps: 60 });
    expect(hub.status().maxFps).toBe(30);
    await bridge.stop();
    expect(hub.status().maxFps).toBe(before);
    await bridge.start({ fps: 24 });
    expect(hub.status().maxFps).toBe(24);
    await bridge.stop();
  });
});
