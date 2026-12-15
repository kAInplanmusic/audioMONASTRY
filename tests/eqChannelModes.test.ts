/**
 * TODO 2.4 C3: Kanalmodus je Band (Stereo/Mid/Side/Links/Rechts) auf allen Pfaden
 * der 12-Band-Kette: Backend-Main, Monitor (ParametricEqNode), eqProcessor-Worklet,
 * Offline-Bounce (EqPluginAdapter). Toleranz ≤ 0,1 dB (docs/DSP_PARITY_TOLERANCES.md, Abschnitt 1).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { EQ_BANDS, EQ_DEFAULT_SLOPE, type EqChannelMode } from '../shared/eqBands';
import { chainMagnitude, eqChannelCode, eqChannelIn, eqChannelOut } from '../shared/eqMath';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { AudioPort } from '../src/core/audio/AudioGraph';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { createSessionRuntime } from '../server/sessionRuntime';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { EqPluginAdapter, EQ_CHANNEL_PARAMS, EQ_GAIN_PARAMS } from '../src/plugins/adapters/EqPluginAdapter';
import { eqAbChannels, eqAbSlopes, eqAbTypes, eqSessionSettings, swapEqAbSlots, type EqAbStore } from '../src/components/eqCompare';
import type { PluginState } from '../src/plugins/types';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

const TOL_DB = 0.1;
const BAND = 6;
const F = EQ_BANDS[BAND].freq;
const STEREO: EqChannelMode[] = EQ_BANDS.map(() => 'stereo');
const gainsWith = (db: number) => EQ_BANDS.map((_, i) => (i === BAND ? db : 0));
const modesWith = (m: EqChannelMode) => EQ_BANDS.map((_, i) => (i === BAND ? m : 'stereo')) as EqChannelMode[];

/** L/R aus Mid-Sinus (F) und Side-Sinus (F · 1,37) – unterschiedliche Kanäle. */
function stereoInput(sr: number, frames: number, midHz = F, sideHz = F * 1.37): [Float32Array, Float32Array] {
  const l = new Float32Array(frames), r = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const m = 0.02 * Math.sin((2 * Math.PI * midHz * i) / sr);
    const s = 0.01 * Math.sin((2 * Math.PI * sideHz * i) / sr);
    l[i] = m + s; r[i] = m - s;
  }
  return [l, r];
}

function monitorRun(l: Float32Array, r: Float32Array, gains: number[], channels: EqChannelMode[] | undefined, sr = 48000): [Float32Array, Float32Array] {
  const graph = new V2MonitorGraph(sr, 128);
  expect(graph.setMasterEqBands(gains, 0, null, null, channels ?? null)).toBe(true);
  const node = graph.masterEq;
  const port = new AudioPort(node, 'output', 'c3-input');
  node.inputs[0].connections[0] = port;
  const oL = new Float32Array(l.length), oR = new Float32Array(r.length);
  for (let s = 0; s < l.length; s += 128) {
    port.buffer = [l.slice(s, s + 128), r.slice(s, s + 128)];
    node.process({ sampleRate: sr, bufferSize: 128, currentTime: s / sr, quantum: 128 });
    const out = node.outputs[0].buffer as Float32Array[];
    oL.set(out[0], s); oR.set(out[1], s);
  }
  return [oL, oR];
}

function backendRun(l: Float32Array, r: Float32Array, gains: number[], channels: EqChannelMode[] | undefined, sr = 96000): [Float32Array, Float32Array] {
  const proc = withLimiterOff(new BackendMainProcessors(sr));
  const packet = sr / 100;
  const main: Record<string, unknown> = { bands: gains };
  if (channels) main.channels = channels;
  const snapshot = { eq: { active: true, parameters: { main }, epoch: 1 } };
  const oL = new Float32Array(l.length), oR = new Float32Array(r.length);
  for (let s = 0; s < l.length; s += packet) {
    const chunk = new Float32Array(packet * 2);
    for (let i = 0; i < packet; i++) { chunk[2 * i] = l[s + i]; chunk[2 * i + 1] = r[s + i]; }
    const out = proc.process(new Map([['song', chunk]]), snapshot);
    for (let i = 0; i < packet; i++) { oL[s + i] = out[2 * i]; oR[s + i] = out[2 * i + 1]; }
  }
  return [oL, oR];
}

function adapterRun(l: Float32Array, r: Float32Array, gains: number[], channels: EqChannelMode[] | undefined, sr = 48000): [Float32Array, Float32Array] {
  const parameters: Record<string, number | string> = {};
  gains.forEach((g, i) => { parameters[EQ_GAIN_PARAMS[i]] = g; });
  if (channels) channels.forEach((c, i) => { parameters[EQ_CHANNEL_PARAMS[i]] = c; });
  const adapter = new EqPluginAdapter();
  adapter.restore({ pluginId: 'eq', state: 'PRO' as PluginState, parameters });
  const oL = l.slice(), oR = r.slice();
  adapter.process({ channels: [oL, oR], sampleRate: sr, timestamp: 0, frameCount: l.length });
  return [oL, oR];
}

type Proc = { port: { onmessage: ((e: { data: unknown }) => void) | null }; process(i: Float32Array[][], o: Float32Array[][]): boolean };
let EqProcessor: new () => Proc;
beforeAll(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.sampleRate = 48000;
  g.currentFrame = 0;
  g.AudioWorkletProcessor = class { port = { onmessage: null, postMessage: () => {} }; };
  g.registerProcessor = () => {};
  ({ EqProcessor } = (await import('../src/audio/worklets/eqProcessor')) as never);
});

function workletRun(l: Float32Array, r: Float32Array, gains: number[], channels: EqChannelMode[] | undefined): [Float32Array, Float32Array] {
  const p = new EqProcessor();
  p.port.onmessage!({ data: { bands: EQ_BANDS.map((b, i) => ({ ...b, gain: gains[i], ...(channels ? { channel: channels[i] } : {}) })) } });
  const oL = new Float32Array(l.length), oR = new Float32Array(r.length);
  for (let s = 0; s < l.length; s += 128) {
    p.process([[l.subarray(s, s + 128), r.subarray(s, s + 128)]], [[oL.subarray(s, s + 128), oR.subarray(s, s + 128)]]);
  }
  return [oL, oR];
}

const mid = (l: ArrayLike<number>, r: ArrayLike<number>, i: number) => (l[i] + r[i]) / 2;
const side = (l: ArrayLike<number>, r: ArrayLike<number>, i: number) => (l[i] - r[i]) / 2;
function ratioDb(ref: (i: number) => number, got: (i: number) => number, from: number, to: number): number {
  let a = 0, b = 0;
  for (let i = from; i < to; i++) { a += ref(i) ** 2; b += got(i) ** 2; }
  return 10 * Math.log10(b / a);
}
function maxDiff(a: (i: number) => number, b: (i: number) => number, n: number): number {
  let m = 0;
  for (let i = 0; i < n; i++) m = Math.max(m, Math.abs(a(i) - b(i)));
  return m;
}
const analyticDb = (db: number, freq: number, sr: number) =>
  20 * Math.log10(chainMagnitude(EQ_BANDS.map((d, i) => ({ type: d.type, freq: d.freq, q: d.q, gainDb: i === BAND ? db : 0, slope: EQ_DEFAULT_SLOPE })), freq, sr));

describe('C3 gemeinsame M/S-Mathematik', () => {
  it('Encode/Decode: L = M + S, R = M − S; Links/Rechts ersetzen nur ihren Kanal', () => {
    const out = [0, 0];
    for (const mode of ['mid', 'side', 'left', 'right'] as const) {
      const code = eqChannelCode(mode);
      eqChannelOut(code, 0.3, -0.1, eqChannelIn(code, 0.3, -0.1), out);
      expect(out[0]).toBeCloseTo(0.3, 15);
      expect(out[1]).toBeCloseTo(-0.1, 15);
    }
    expect(eqChannelIn(eqChannelCode('mid'), 0.3, -0.1)).toBeCloseTo(0.1, 15);
    expect(eqChannelIn(eqChannelCode('side'), 0.3, -0.1)).toBeCloseTo(0.2, 15);
    expect(eqChannelCode('quatsch')).toBe(0);
  });
});

describe('C3 Standard Stereo ist auf allen Pfaden bit-identisch', () => {
  const gains = [4, 2, -3, 0, 1.5, -2, 3, 0, -4, 2.5, 5, -1];
  const run = (fn: typeof monitorRun, sr: number) => {
    const [l, r] = stereoInput(sr, sr / 4);
    const a = fn(l, r, gains, undefined, sr);
    const b = fn(l, r, gains, STEREO, sr);
    expect(Array.from(b[0])).toEqual(Array.from(a[0]));
    expect(Array.from(b[1])).toEqual(Array.from(a[1]));
  };
  it('Monitor', () => run(monitorRun, 48000));
  it('Backend-Main', () => run(backendRun, 96000));
  it('Offline-Bounce (EqPluginAdapter)', () => run(adapterRun, 48000));
  it('eqProcessor-Worklet', () => run((l, r, g, c) => workletRun(l, r, g, c), 48000));
});

describe('C3 Mid/Side/Links/Rechts wirken nur auf ihren Anteil (alle Pfade)', () => {
  const paths: [string, typeof monitorRun, number][] = [
    ['Monitor', monitorRun, 48000],
    ['Backend-Main', backendRun, 96000],
    ['Bounce', adapterRun, 48000],
    ['Worklet', (l, r, g, c) => workletRun(l, r, g, c), 48000],
  ];
  for (const [name, fn, sr] of paths) {
    it(`${name}: Mid +12 dB hebt M um die SSOT-Kurve, S bleibt unverändert`, () => {
      const frames = sr;
      const [l, r] = stereoInput(sr, frames, F, F);
      const [oL, oR] = fn(l, r, gainsWith(12), modesWith('mid'), sr);
      const got = ratioDb((i) => mid(l, r, i), (i) => mid(oL, oR, i), frames / 2, frames);
      expect(Math.abs(got - analyticDb(12, F, sr))).toBeLessThanOrEqual(TOL_DB);
      expect(maxDiff((i) => side(l, r, i), (i) => side(oL, oR, i), frames)).toBeLessThan(1e-6);
    });
    it(`${name}: Side −12 dB senkt S um die SSOT-Kurve, M bleibt unverändert`, () => {
      const frames = sr;
      const [l, r] = stereoInput(sr, frames, F, F);
      const [oL, oR] = fn(l, r, gainsWith(-12), modesWith('side'), sr);
      const got = ratioDb((i) => side(l, r, i), (i) => side(oL, oR, i), frames / 2, frames);
      expect(Math.abs(got - analyticDb(-12, F, sr))).toBeLessThanOrEqual(TOL_DB);
      expect(maxDiff((i) => mid(l, r, i), (i) => mid(oL, oR, i), frames)).toBeLessThan(1e-6);
    });
    it(`${name}: Links/Rechts filtern nur ihren Kanal`, () => {
      const frames = sr / 2;
      const [l, r] = stereoInput(sr, frames);
      const [lL, lR] = fn(l, r, gainsWith(12), modesWith('left'), sr);
      expect(Array.from(lR)).toEqual(Array.from(r));
      expect(maxDiff((i) => lL[i], (i) => l[i], frames)).toBeGreaterThan(1e-3);
      const [rL, rR] = fn(l, r, gainsWith(12), modesWith('right'), sr);
      expect(Array.from(rL)).toEqual(Array.from(l));
      expect(maxDiff((i) => rR[i], (i) => r[i], frames)).toBeGreaterThan(1e-3);
    });
  }

  it('Parität Monitor (48 kHz) = Bounce (48 kHz) = Worklet bei Mid-Band', () => {
    const [l, r] = stereoInput(48000, 48000 / 2);
    const a = monitorRun(l, r, gainsWith(9), modesWith('mid'));
    const b = adapterRun(l, r, gainsWith(9), modesWith('mid'));
    const c = workletRun(l, r, gainsWith(9), modesWith('mid'));
    for (const other of [b, c]) {
      expect(Math.abs(ratioDb((i) => a[0][i], (i) => other[0][i], 4800, 24000))).toBeLessThanOrEqual(TOL_DB);
      expect(Math.abs(ratioDb((i) => a[1][i], (i) => other[1][i], 4800, 24000))).toBeLessThanOrEqual(TOL_DB);
    }
  });
});

describe('C3 A/B-Slots und Session-Settings tragen die Kanalmodi', () => {
  it('A→B→A behält Kanalmodi; alte Slots ohne Modi = Stereo', () => {
    const store = (g: number, m: EqChannelMode): EqAbStore => ({
      gains: EQ_BANDS.map(() => g), qs: EQ_BANDS.map((b) => b.q), types: EQ_BANDS.map((b) => b.type),
      slopes: EQ_BANDS.map(() => EQ_DEFAULT_SLOPE), channels: modesWith(m),
    });
    const a = store(3, 'side');
    const b = store(-2, 'left');
    const first = swapEqAbSlots(a, null);
    const saved = JSON.parse(JSON.stringify(eqSessionSettings({
      gains: b.gains, qs: b.qs, power: true, preampDb: 0, ab: { slot: 'B', other: first.park }, types: b.types, slopes: b.slopes, channels: b.channels,
    })));
    expect(saved.channels[BAND]).toBe('left');
    const o = saved.ab.other;
    const back = swapEqAbSlots(b, { gains: o.gains, qs: o.qs, types: eqAbTypes(o.types), slopes: eqAbSlopes(o.slopes), channels: eqAbChannels(o.channels) });
    expect(back.load.channels[BAND]).toBe('side');
    expect(back.park.channels[BAND]).toBe('left');
    expect(eqAbChannels(undefined)).toEqual(STEREO);
    expect(eqAbChannels(EQ_BANDS.map(() => 'kaputt'))).toEqual(STEREO);
  });
});

describe('C3 nur Halter schreibt Kanalmodi (Backend-Main aus eqMONK-Settings)', () => {
  it('Nicht-Halter wird abgewiesen, Halter-Stand wirkt im Backend', async () => {
    const runtime = createSessionRuntime();
    const write = (user: string, settings: unknown) => runtime.session.setPluginSettings('eq', user, settings, Date.now(),
      () => runtime.delegations.valid({ pluginId: 'eq', generationId: undefined as unknown as string }, user, 'eq'));
    await runtime.acquirePluginLock('eq', 'a');
    runtime.session.applyEvent({ id: crypto.randomUUID(), type: 'plugin-state', senderUserId: 'a', pluginId: 'eq', state: 'PRO' });
    const settings = (m: EqChannelMode) => ({ gains: gainsWith(12), qs: EQ_BANDS.map((b) => b.q), power: true, channels: modesWith(m) });
    expect(write('a', settings('left')).ok).toBe(true);
    expect(write('viewer', settings('right')).ok).toBe(false);
    expect((runtime.session.getPluginSettings('eq')?.settings.channels as string[])[BAND]).toBe('left');
    const sr = 48000;
    const proc = withLimiterOff(new BackendMainProcessors(sr));
    const [l, r] = stereoInput(sr, sr / 5);
    const oR = new Float32Array(l.length);
    const oL = new Float32Array(l.length);
    for (let s = 0; s < l.length; s += sr / 100) {
      const chunk = new Float32Array(sr / 50);
      for (let i = 0; i < sr / 100; i++) { chunk[2 * i] = l[s + i]; chunk[2 * i + 1] = r[s + i]; }
      const out = proc.process(new Map([['song', chunk]]), mainProcessorSnapshot(runtime.session, runtime.delegations));
      for (let i = 0; i < sr / 100; i++) { oL[s + i] = out[2 * i]; oR[s + i] = out[2 * i + 1]; }
    }
    // Nur links gefiltert: rechts ≈ Eingang (Backend-Main rendert sonst flach), links angehoben.
    expect(maxDiff((i) => oR[i], (i) => r[i], l.length)).toBeLessThan(1e-4);
    expect(ratioDb((i) => l[i], (i) => oL[i], l.length / 2, l.length)).toBeGreaterThan(3);
  });
});
