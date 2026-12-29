import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachBackendMainTransport } from '../server/backendMainTransport';
import { backendMainFrameServerMs, encodeBackendMainInput, followBackendMainAnchor, type BackendMainChunk } from '../src/core/transport/backendMainProtocol';
import { BackendMainPlayback, connectBackendMain } from '../src/core/transport/backendMainClient';
import { mainClickAlign } from '../src/core/audio/live/followClickAlign';

class FakeContext {
  sampleRate = 48000; currentTime = 0; state: AudioContextState = 'suspended'; destination = {};
  resume = async () => { this.state = 'running'; };
  close = async () => { this.state = 'closed'; };
  createBuffer(_c: number, frames: number, sampleRate: number) {
    const ch = [new Float32Array(frames), new Float32Array(frames)];
    return { sampleRate, numberOfChannels: 2, length: frames, duration: frames / sampleRate, getChannelData: (i: number) => ch[i] };
  }
  createGain() { return { connect: () => {}, disconnect: () => {} }; }
  createBufferSource() { return { start: vi.fn(), stop: vi.fn(), disconnect: vi.fn(), connect: vi.fn(), onended: null, buffer: null }; }
}
let context: FakeContext;
vi.mock('../src/utils/audioContextFactory', () => ({ createMainOutputAudioContext: () => context }));

const closers: Array<() => void> = [];
afterEach(() => { while (closers.length) closers.pop()!(); mainClickAlign.reset(); vi.restoreAllMocks(); });

describe('I1 Backend-Main serverMs', () => {
  it('derives serverMs from the frame anchor, not from send time', () => {
    expect(backendMainFrameServerMs(1_000_000, 0, 96000)).toBe(1_000_000);
    expect(backendMainFrameServerMs(1_000_000, 9600, 96000)).toBe(1_000_100);
    expect(backendMainFrameServerMs(1_000_000, 4800, 48000)).toBe(1_000_100);
  });

  it('follows an NTP step of the wall clock smoothly and never lets serverMs run backwards', () => {
    for (const step of [-250, 250]) {
      let anchor = 1_000_000, last = -Infinity;
      for (let block = 1; block <= 3000; block++) { // 30 s in 10-ms-Blöcken, NTP-Sprung nach 1 s
        const elapsed = block * 10, wall = 1_000_000 + elapsed + (block > 100 ? step : 0);
        anchor = followBackendMainAnchor(anchor, wall, elapsed, 10);
        const serverMs = backendMainFrameServerMs(anchor, block * 960, 96000);
        expect(serverMs).toBeGreaterThan(last); last = serverMs;
      }
      expect(Math.abs(anchor - (1_000_000 + step))).toBeLessThanOrEqual(2);
    }
    expect(followBackendMainAnchor(1000, 1001, 0, 10)).toBe(1000); // Auflösung von Date.now
    expect(followBackendMainAnchor(5, NaN, 0, 10)).toBe(5);
  });

  it('client parses chunk metadata with and without serverMs (backward compatible)', async () => {
    const sockets: any[] = [];
    vi.stubGlobal('location', { href: 'http://localhost/', protocol: 'http:' });
    const got: BackendMainChunk[] = [];
    connectBackendMain({ ticket: 't', session: 's', role: 'pa' }, { ready: () => {}, chunk: async m => { got.push(m); }, error: e => { throw e; } }, () => { const s: any = { close() {} }; sockets.push(s); return s; });
    const send = (data: unknown) => sockets[0].onmessage({ data });
    const base = { type: 'chunk', sequence: 0, startFrame: 0, frames: 4800, sampleRate: 48000, format: 's24le' };
    send(JSON.stringify(base)); send(new ArrayBuffer(6));
    send(JSON.stringify({ ...base, sequence: 1, startFrame: 4800, serverMs: 1234.5 })); send(new ArrayBuffer(6));
    await new Promise(r => setTimeout(r, 10));
    vi.unstubAllGlobals();
    expect(got[0].serverMs).toBeUndefined();
    expect(got[1].serverMs).toBe(1234.5);
    expect(JSON.parse(JSON.stringify(got[1]))).toEqual({ ...base, sequence: 1, startFrame: 4800, serverMs: 1234.5 });
  });

  it('server stamps every chunk monotonically and consistent with startFrame/sampleRate', async () => {
    const server = createServer();
    const before = Date.now();
    const transport = attachBackendMainTransport(server, { authenticate: () => 'u', authorize: () => true, encoding: 'pcm24', sampleRate: () => 48000 });
    closers.push(() => { transport.close(); server.close(); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const base = `ws://127.0.0.1:${port}/api/main-audio?session=studio`;
    const receiver = new WebSocket(`${base}&role=pa`); receiver.on('error', () => {}); closers.push(() => receiver.terminate());
    const metas: any[] = [];
    receiver.on('message', (data, binary) => { if (!binary) { const m = JSON.parse(data.toString()); if (m.type === 'chunk') metas.push(m); } });
    await once(receiver, 'open');
    const contributor = new WebSocket(`${base}&role=contributor&plugin=synth`); contributor.on('error', () => {}); closers.push(() => contributor.terminate());
    const [ready] = await once(contributor, 'message');
    contributor.send(encodeBackendMainInput(0, JSON.parse(ready.toString()).frame + 4800, Buffer.alloc(4800 * 6)));
    const deadline = Date.now() + 4000;
    while (metas.length < 4 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
    expect(metas.length).toBeGreaterThanOrEqual(4);
    const anchor = metas[0].serverMs - metas[0].startFrame * 1000 / metas[0].sampleRate;
    expect(anchor).toBeGreaterThanOrEqual(before - 50);
    expect(anchor).toBeLessThanOrEqual(Date.now());
    for (let i = 0; i < metas.length; i++) {
      expect(typeof metas[i].serverMs).toBe('number');
      expect(metas[i].serverMs - metas[i].startFrame * 1000 / metas[i].sampleRate).toBeCloseTo(anchor, 6);
      if (i) expect(metas[i].serverMs).toBeGreaterThan(metas[i - 1].serverMs);
    }
  });

  it('playback with stamped packets yields a "gemessen" alignment; unstamped stays "konfiguriert"', async () => {
    mainClickAlign.reset(); mainClickAlign.setPath('backend');
    vi.spyOn(performance, 'now').mockReturnValue(10_000);
    context = new FakeContext();
    const plain = new BackendMainPlayback(() => 0);
    await plain.activate(48000);
    await plain.play({ type: 'chunk', sequence: 0, startFrame: 0, frames: 4800, sampleRate: 48000, format: 's24le' }, new ArrayBuffer(4800 * 6));
    expect(mainClickAlign.current(10_000).source).toBe('konfiguriert');
    await plain.close();
    context = new FakeContext();
    const player = new BackendMainPlayback(() => 0);
    await player.activate(48000);
    // Gesendet bei Serverzeit 9_700 für startFrame; Ausspielung bei 10_000 + 500 ms Vorlauf.
    await player.play({ type: 'chunk', sequence: 0, startFrame: 0, frames: 4800, sampleRate: 48000, format: 's24le', serverMs: 9_700 }, new ArrayBuffer(4800 * 6));
    const a = mainClickAlign.current(10_000);
    expect(a.source).toBe('gemessen');
    expect(a.delayMs).toBeCloseTo(800, 6);
  });
});
