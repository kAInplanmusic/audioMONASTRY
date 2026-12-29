/** Lautsprecher-Ausgang am PA-Gerät: Weg des Tons, Schutz vor ungefiltertem Ton, Umrechnung der Abtastrate, Stand vom Server. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpeakerOutput, type SpeakerStatus } from '../src/core/transport/speakerOutput';
import { BackendMainPlayback } from '../src/core/transport/backendMainClient';
import { encodeFir } from '../src/core/dsp/firImport';
import { speakerFirKey } from '../src/core/dsp/speakerSettings';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import { speakerOutputState } from '../server/speakerOutput';

type Fake = { connections: unknown[]; connect(n: unknown): void; disconnect(): void };
const node = <T extends object>(extra: T): T & Fake => ({ connections: [], connect(n: unknown) { this.connections.push(n); }, disconnect() { this.connections = []; }, ...extra }) as T & Fake;
let worklets: (Fake & { port: { postMessage: ReturnType<typeof vi.fn>; onmessage: ((e: unknown) => void) | null }; options: AudioWorkletNodeOptions })[] = [];
let strictFails = false;
class FakeContext {
  sampleRate: number; currentTime = 0; state = 'running';
  destination = { maxChannelCount: 6, channelCount: 2, channelInterpretation: 'speakers' };
  audioWorklet = { addModule: vi.fn(async () => {}) };
  gain = node({}); sources: { buffer: { length: number; data: Float32Array[] }; at: number; target: unknown }[] = [];
  constructor(rate: number) { this.sampleRate = rate; }
  createGain() { return this.gain; }
  resume = async () => {}; close = async () => {};
  createBuffer(_c: number, frames: number, rate: number) { const data = [new Float32Array(frames), new Float32Array(frames)]; return { sampleRate: rate, numberOfChannels: 2, length: frames, duration: frames / rate, data, getChannelData: (c: number) => data[c] }; }
  createBufferSource() { const s = { buffer: null as never, at: 0, target: null as unknown, connect(t: unknown) { s.target = t; }, disconnect() {}, stop() {}, start(t: number) { s.at = t; }, onended: null }; this.sources.push(s); return s; }
}
let made: FakeContext;
vi.mock('../src/utils/audioContextFactory', () => ({
  createMainOutputAudioContext: (rate: number) => { if (strictFails) throw new Error('rejected'); return (made = new FakeContext(rate)); },
  createDeviceRateContext: () => (made = new FakeContext(44100)),
  createMainDecoder: () => ({ decodeAudioData: vi.fn() }),
}));
vi.mock('../src/core/platform/audioWake', () => ({ keepAwake: () => () => {} }));
beforeEach(() => {
  worklets = []; strictFails = false;
  vi.stubGlobal('AudioWorkletNode', class { constructor(_c: unknown, _n: string, options: AudioWorkletNodeOptions) { const w = node({ port: { postMessage: vi.fn(), onmessage: null }, options }); worklets.push(w as never); return w; } });
});
afterEach(() => vi.unstubAllGlobals());
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const posted = (type: string) => worklets[0].port.postMessage.mock.calls.map((c) => c[0]).filter((m) => m.type === type);

describe('SpeakerOutput', () => {
  it('ohne Einstellung geht der Main unverändert ans Gerät', async () => {
    const ctx = new FakeContext(48000), out = new SpeakerOutput();
    expect(out.attach(ctx as never)).toBe(ctx.gain); await flush();
    expect(ctx.gain.connections).toEqual([ctx.destination]); expect(worklets).toHaveLength(0);
  });

  it('eingeschaltet: alle Gerätekanäle diskret, bis dahin still; aus: wieder Stereo', async () => {
    const status: SpeakerStatus[] = [], ctx = new FakeContext(48000), out = new SpeakerOutput((s) => status.push(s));
    out.receive({ type: 'speaker-output', settings: { on: true, out: Array(8).fill({ l: 1 }) } });
    out.attach(ctx as never);
    expect(ctx.gain.connections, 'Worklet lädt noch').toEqual([]);
    await flush();
    expect(ctx.gain.connections).toEqual([worklets[0]]);
    expect(worklets[0].options.outputChannelCount).toEqual([6]);
    expect(ctx.destination).toMatchObject({ channelCount: 6, channelInterpretation: 'discrete' });
    expect(status.at(-1)?.notice).toContain('nur 6 Ausgänge');
    out.receive({ type: 'speaker-output', settings: { on: false } }); await flush();
    expect(ctx.gain.connections).toEqual([ctx.destination]);
    expect(ctx.destination).toMatchObject({ channelCount: 2, channelInterpretation: 'speakers' });
  });

  it('fehlt eine FIR-Datei oder das Worklet, bleibt der Ausgang still', async () => {
    const ctx = new FakeContext(48000), out = new SpeakerOutput();
    out.receive({ type: 'speaker-output', settings: { on: true, room: 'raum01' } });
    out.attach(ctx as never); await flush();
    expect(ctx.gain.connections).toEqual([]);
    out.receive({ type: 'speaker-fir', id: 'raum01', data: encodeFir({ rate: 48000, channels: [Float32Array.of(1, 0.5)] }) }); await flush();
    expect(ctx.gain.connections).toEqual([worklets[0]]);
    expect(posted('fir')).toEqual([{ type: 'fir', id: 'raum01', channels: [Float32Array.of(1, 0.5)] }]);
    // Eine Regleränderung schickt die Koeffizienten nicht noch einmal.
    out.receive({ type: 'speaker-output', settings: { on: true, room: 'raum01', volume: -3 } }); await flush();
    expect(posted('fir')).toHaveLength(1); expect(posted('setup')).toHaveLength(2);

    const broken = new FakeContext(48000), status: SpeakerStatus[] = [], out2 = new SpeakerOutput((s) => status.push(s));
    broken.audioWorklet.addModule.mockRejectedValue(new Error('404'));
    out2.receive({ type: 'speaker-output', settings: { on: true } }); out2.attach(broken as never); await flush();
    expect(broken.gain.connections).toEqual([]); expect(status.at(-1)?.notice).toContain('bleibt still');
  });
});

describe('Umrechnung, wenn das Gerät die Main-Rate ablehnt', () => {
  it('spielt lückenlos in Geräterate weiter', async () => {
    strictFails = true;
    const player = new BackendMainPlayback();
    await player.activate(48000);
    expect(player.convertedRate).toBe(44100);
    const frames = 4800, hz = 1000;
    for (let k = 0; k < 10; k++) {
      const pcm = new DataView(new ArrayBuffer(frames * 6));
      for (let i = 0; i < frames; i++) { const v = Math.round(Math.sin((2 * Math.PI * hz * (k * frames + i)) / 48000) * 4e6); for (const c of [0, 3]) { pcm.setUint8(i * 6 + c, v & 255); pcm.setUint8(i * 6 + c + 1, (v >> 8) & 255); pcm.setUint8(i * 6 + c + 2, (v >> 16) & 255); } }
      expect(await player.play({ type: 'chunk', sequence: k, startFrame: k * frames, frames, sampleRate: 48000, format: 's24le' }, pcm.buffer)).toBe(true);
    }
    const all: number[] = [];
    made.sources.forEach((s, i) => { if (i) expect(s.at).toBeCloseTo(made.sources[i - 1].at + made.sources[i - 1].buffer.length / 44100, 9); all.push(...s.buffer.data[0]); });
    expect(Math.abs(all.length - 44100)).toBeLessThan(64);
    let worst = 0;
    for (let i = 100; i < all.length; i++) worst = Math.max(worst, Math.abs(all[i] - (4e6 / 8388608) * Math.sin((2 * Math.PI * hz * i) / 44100)));
    expect(worst, 'keine Naht zwischen den Paketen').toBeLessThan(1e-3);
    await player.close();
  });
});

it('Server: Stand und Dateien kommen aus der Session, unabhängig vom Modus von dspMONK', () => {
  const session = new AuthoritativeSession();
  expect(speakerOutputState(session)).toMatchObject({ version: 0, settings: null, files: [] });
  vi.spyOn(session, 'getPluginSettings').mockReturnValue({ settings: { output: { on: true, room: 'raum01' } }, revision: 7, updatedBy: 'u', updatedAt: 0 });
  session.storeSet(speakerFirKey('raum01'), '{"x":1}', 'u');
  const state = speakerOutputState(session);
  expect(state).toMatchObject({ version: 7, files: ['raum01'] });
  expect(state.file('raum01')).toBe('{"x":1}'); expect(state.file('fehlt1')).toBeNull();
});
