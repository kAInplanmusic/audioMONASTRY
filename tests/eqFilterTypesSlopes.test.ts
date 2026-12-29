/**
 * TODO 2.4 C2: Filtertypen je Band (Notch, Bandpass, Allpass, Tilt, Shelves,
 * Glocke, Cuts) und Steilheit der Cuts (12/24/36/48 dB/Okt. als Biquad-Kaskade).
 *
 * 1. Standardeinstellungen bit-gleich mit dem Stand vor C2 (SHA-256 der
 *    Ausgaben von Monitor-Main-EQ, Backend-Main-EQ und Bounce-Adapter, mit dem
 *    unveränderten Code vor C2 aufgezeichnet).
 * 2. Betragsfrequenzgang jedes Typs (shared/eqMath) gegen den analogen
 *    Prototyp mit Bilinear-Frequenzverzerrung, Ω = tan(ω/2) / tan(ω0/2).
 * 3. Kaskaden-Flanke im Live-Knoten gemessen ≈ n · 12 dB/Okt.
 * 4. Monitor (48 kHz) = Backend (96 kHz) = Bounce-Adapter = eqMath für
 *    nicht-standardmäßige Typen (Vorgehen wie eqMonitorBackendParity.test.ts,
 *    Toleranz ≤ 0,1 dB, docs/DSP_PARITY_TOLERANCES.md Abschnitt 1).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { EQ_BANDS, EQ_BAND_TYPES, EQ_DEFAULT_SLOPE, type EqBandType } from '../shared/eqBands';
import { biquadCoefficients, biquadMagnitude, chainMagnitude, clampShelfSlope, type EqBandParams } from '../shared/eqMath';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { AudioPort } from '../src/core/audio/AudioGraph';
import { ParametricEqNode } from '../src/core/audio/nodes/processingNodes';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { EqPluginAdapter, EQ_GAIN_PARAMS, EQ_SLOPE_PARAMS, EQ_TYPE_PARAMS } from '../src/plugins/adapters/EqPluginAdapter';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.


const PROBE_GAINS = [4, 2, -3, 0, 1.5, -2, 3, 0, -4, 5];
const PROBE_PREAMP = -3;

function signal(frames: number): Float32Array {
  let seed = 12345;
  const x = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    x[i] = 0.2 * ((seed / 4294967296) * 2 - 1) + 0.1 * Math.sin(i * 0.01);
  }
  return x;
}

function hash(parts: Float32Array[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(Buffer.from(p.buffer, p.byteOffset, p.byteLength));
  return h.digest('hex');
}

function monitorHash(types?: unknown[], slopes?: number[], design?: string): string {
  const graph = new V2MonitorGraph(48000, 128);
  graph.setMasterEqBands(PROBE_GAINS, PROBE_PREAMP, types, slopes, undefined, design);
  const node = graph.masterEq;
  const x = signal(4800);
  const yl = new Float32Array(x.length);
  const yr = new Float32Array(x.length);
  const port = new AudioPort(node, 'output', 'probe');
  node.inputs[0].connections[0] = port;
  for (let s = 0; s < x.length; s += 128) {
    const l = x.slice(s, s + 128);
    const r = l.map((v) => -0.5 * v);
    port.buffer = [l, r];
    node.process({ sampleRate: 48000, bufferSize: 128, currentTime: s / 48000, quantum: 128 });
    const out = node.outputs[0].buffer as Float32Array[];
    yl.set(out[0], s); yr.set(out[1], s);
  }
  return hash([yl, yr]);
}

function backendHash(extra: Record<string, unknown> = {}): string {
  const proc = withLimiterOff(new BackendMainProcessors(96000));
  const x = signal(9600);
  const parts: Float32Array[] = [];
  const snapshot = { eq: { active: true, parameters: { main: { bands: PROBE_GAINS, preampDb: PROBE_PREAMP, ...extra } }, epoch: 1 } };
  for (let s = 0; s < x.length; s += 960) {
    const chunk = new Float32Array(1920);
    for (let i = 0; i < 960; i++) { chunk[2 * i] = x[s + i]; chunk[2 * i + 1] = 0.5 * x[s + i]; }
    parts.push(proc.process(new Map([['song', chunk]]), snapshot as never).slice());
  }
  return hash(parts);
}

function adapterHash(extra: Record<string, number | string> = {}): string {
  const a = new EqPluginAdapter();
  const parameters: Record<string, number | string> = { preamp: PROBE_PREAMP };
  PROBE_GAINS.forEach((g, i) => { parameters[`gain${i}`] = g; });
  Object.assign(parameters, extra);
  a.restore({ pluginId: 'eq', state: 'PRO' as never, parameters });
  const x = signal(4800);
  const parts: Float32Array[] = [];
  for (let s = 0; s < x.length; s += 128) {
    const l = x.slice(s, s + 128);
    const r = l.map((v) => 0.25 * v);
    const out = a.process({ channels: [l, r], sampleRate: 48000, timestamp: 0, frameCount: 128 });
    parts.push(out.channels[0].slice(), out.channels[1].slice());
  }
  return hash(parts);
}

/**
 * RBJ-Entwurf (`design: 'rbj'`). Am 2026-12-29 mit dem 10-Band-Satz neu aufgezeichnet; der
 * Rechenweg selbst blieb dabei unverändert (nur `shared/eqBands.ts` wechselte von 12 auf 10 Bänder).
 */
const BASELINE = {
  monitor: 'ee97d458998dcb365596f187293ecab90aa654c732a0ee74956bca51ff2b0e1c',
  backend: '6d0e281a45e46c69bc40ab27dc5324da8a515c9badbf20c0a0619ae0235a8405',
  adapter: '409aa11e6c820fd2d3cf2ac3e4568645ae898aa4f14cd93c718cd9d64a86c965',
};
/**
 * TODO 2.4 C4 (Betreiber 2026-12-15): Standard ist der matched-Entwurf. Mit diesem Stand
 * aufgezeichnet; unabhaengig geprueft ueber den Frequenzgang gegen das analoge Vorbild
 * (`tests/eqMatchedParityC4.test.ts`, `tests/eqCrampingC4.test.ts`) und ueber Gleichheit
 * zum ausdruecklichen `design: 'matched'` unten.
 */
const BASELINE_MATCHED = {
  monitor: '87bbc5e151975ab623df7715b2804028c50b924d2bd1edb972db26ec82887691',
  backend: '048568d2437328a5c03b36ce2bcce44d4786be0853fce9ae329c42ae729a2446',
  adapter: 'f86d6f94b3e50e9f88bf1e9c304fbf842a0595ef434d9f2747be972cff994ab6',
};
const DEFAULT_TYPES = EQ_BANDS.map((b) => b.type);
const DEFAULT_SLOPES = EQ_BANDS.map(() => EQ_DEFAULT_SLOPE);

describe('C2: Standardeinstellungen bit-gleich mit dem Stand vor C2', () => {
  it('Monitor-Main-EQ (ohne und mit ausdrücklichen Standardtypen)', () => {
    expect(monitorHash(undefined, undefined, 'rbj')).toBe(BASELINE.monitor);
    expect(monitorHash(DEFAULT_TYPES, DEFAULT_SLOPES, 'rbj')).toBe(BASELINE.monitor);
    expect(monitorHash()).toBe(BASELINE_MATCHED.monitor);
    expect(monitorHash(DEFAULT_TYPES, DEFAULT_SLOPES)).toBe(BASELINE_MATCHED.monitor);
    expect(monitorHash(undefined, undefined, 'matched')).toBe(BASELINE_MATCHED.monitor);
  });
  it('Backend-Main-EQ (ohne und mit ausdrücklichen Standardtypen)', () => {
    expect(backendHash({ design: 'rbj' })).toBe(BASELINE.backend);
    expect(backendHash({ types: DEFAULT_TYPES, slopes: DEFAULT_SLOPES, design: 'rbj' })).toBe(BASELINE.backend);
    expect(backendHash()).toBe(BASELINE_MATCHED.backend);
    expect(backendHash({ types: DEFAULT_TYPES, slopes: DEFAULT_SLOPES })).toBe(BASELINE_MATCHED.backend);
    expect(backendHash({ design: 'matched' })).toBe(BASELINE_MATCHED.backend);
  });
  it('Bounce-Adapter (ohne und mit ausdrücklichen Standardtypen)', () => {
    expect(adapterHash({ design: 'rbj' })).toBe(BASELINE.adapter);
    const extra: Record<string, number | string> = {};
    EQ_BANDS.forEach((b, i) => { extra[EQ_TYPE_PARAMS[i]] = b.type; extra[EQ_SLOPE_PARAMS[i]] = 12; });
    expect(adapterHash({ ...extra, design: 'rbj' })).toBe(BASELINE.adapter);
    expect(adapterHash()).toBe(BASELINE_MATCHED.adapter);
    expect(adapterHash(extra)).toBe(BASELINE_MATCHED.adapter);
    expect(adapterHash({ design: 'matched' })).toBe(BASELINE_MATCHED.adapter);
  });
  it('ein nicht-standardmäßiger Typ ändert die Ausgabe (Gegenprobe)', () => {
    const types = DEFAULT_TYPES.slice();
    types[4] = 'notch';
    expect(monitorHash(types, DEFAULT_SLOPES)).not.toBe(BASELINE.monitor);
  });
});

// ---------------------------------------------------------------------------
// 2. Analytischer Betragsfrequenzgang je Typ
// ---------------------------------------------------------------------------

type C = [number, number];
const cabs = (a: C): number => Math.hypot(a[0], a[1]);
/** Polynom c2·s² + c1·s + c0 bei s = jΩ. */
const poly = (c2: number, c1: number, c0: number, w: number): C => [c0 - c2 * w * w, c1 * w];

/** Analoger RBJ-Prototyp |H(jΩ)| (Ω normiert auf die Bandfrequenz). */
function analogMagnitude(type: EqBandType, gainDb: number, q: number, w: number): number {
  const a = Math.pow(10, gainDb / 40);
  // Shelves/Tilt: q ist die Steilheit S; 1/Q = sqrt((A + 1/A)(1/S − 1) + 2).
  const shelfInvQ = Math.sqrt((a + 1 / a) * (1 / q - 1) + 2);
  const den = poly(1, 1 / q, 1, w);
  switch (type) {
    case 'lowpass': return cabs(poly(0, 0, 1, w)) / cabs(den);
    case 'highpass': return cabs(poly(1, 0, 0, w)) / cabs(den);
    case 'bandpass': return cabs(poly(0, 1 / q, 0, w)) / cabs(den);
    case 'notch': return cabs(poly(1, 0, 1, w)) / cabs(den);
    case 'allpass': return cabs(poly(1, -1 / q, 1, w)) / cabs(den);
    case 'peaking': return cabs(poly(1, a / q, 1, w)) / cabs(poly(1, 1 / (a * q), 1, w));
    case 'lowshelf': {
      const k = Math.sqrt(a) * shelfInvQ;
      return a * cabs(poly(1, k, a, w)) / cabs(poly(a, k, 1, w));
    }
    case 'highshelf': case 'tilt': {
      const k = Math.sqrt(a) * shelfInvQ;
      const m = a * cabs(poly(a, k, 1, w)) / cabs(poly(1, k, a, w));
      return type === 'tilt' ? m / a : m;
    }
  }
}

describe('C2: Betragsfrequenzgang jedes Typs = analytischer Prototyp (bilinear)', () => {
  const SR = 48000;
  const F0 = 1000;
  for (const type of EQ_BAND_TYPES) {
    for (const gainDb of [6, -9]) {
      it(`${type} bei ${gainDb} dB`, () => {
        const q = clampShelfSlope(type, 0.9, gainDb);
        const co = biquadCoefficients({ type, freq: F0, q, gainDb }, SR);
        const tan0 = Math.tan(Math.PI * F0 / SR);
        for (const f of [50, 200, 700, 1000, 1400, 3000, 9000, 18000]) {
          // Notch: Nullstelle bei f0 (beide Seiten 0) – dort separat geprüft.
          if (type === 'notch' && f === F0) {
            expect(biquadMagnitude(co, f, SR)).toBeLessThan(1e-9);
            continue;
          }
          const w = Math.tan(Math.PI * f / SR) / tan0;
          const digital = biquadMagnitude(co, f, SR);
          const analog = analogMagnitude(type, gainDb, q, w);
          expect(Math.abs(20 * Math.log10(digital / analog))).toBeLessThan(1e-6);
        }
      });
    }
  }

  it('Tilt: tief −g/2, hoch +g/2, Drehpunkt 0 dB', () => {
    const co = biquadCoefficients({ type: 'tilt', freq: 1000, q: 0.7, gainDb: 8 }, SR);
    expect(20 * Math.log10(biquadMagnitude(co, 20, SR))).toBeCloseTo(-4, 1);
    expect(20 * Math.log10(biquadMagnitude(co, 22000, SR))).toBeCloseTo(4, 1);
    expect(20 * Math.log10(biquadMagnitude(co, 1000, SR))).toBeCloseTo(0, 6);
  });
});

// ---------------------------------------------------------------------------
// 3. Kaskaden-Flanke im Live-Knoten
// ---------------------------------------------------------------------------

function nodeDb(node: ParametricEqNode, freq: number, sr = 48000): number {
  const block = 128;
  const frames = sr;
  const x = Float32Array.from({ length: frames }, (_, i) => 0.5 * Math.sin((2 * Math.PI * freq * i) / sr));
  const y = new Float32Array(frames);
  node.reset();
  const port = new AudioPort(node, 'output', 'slope-input');
  node.inputs[0].connections[0] = port;
  for (let s = 0; s < frames; s += block) {
    port.buffer = [x.slice(s, s + block)];
    node.process({ sampleRate: sr, bufferSize: block, currentTime: s / sr, quantum: block });
    y.set((node.outputs[0].buffer as Float32Array[])[0], s);
  }
  let ex = 0;
  let ey = 0;
  for (let i = frames / 2; i < frames; i++) { ex += x[i] * x[i]; ey += y[i] * y[i]; }
  return 10 * Math.log10(ey / ex);
}

describe('C2: Steilheit der Cuts als Biquad-Kaskade (gemessen)', () => {
  for (const slope of [12, 24, 36, 48]) {
    const n = slope / 12;
    it(`Low-Cut ${slope} dB/Okt.: Flanke ≈ ${slope} dB/Okt. (${n} Biquads)`, () => {
      const node = new ParametricEqNode('cut', [{ id: 'c', type: 'peaking', freq: 2000, q: 0.707 }]);
      node.setBandShape(0, 'highpass', slope);
      const perOctave = nodeDb(node, 1000) - nodeDb(node, 500);
      expect(Math.abs(perOctave - slope)).toBeLessThan(0.5);
      // Kaskade = Produkt der eqMath-Stufen.
      const expected = 20 * Math.log10(chainMagnitude([{ type: 'highpass', freq: 2000, q: 0.707, gainDb: 0, slope }], 500, 48000));
      expect(Math.abs(nodeDb(node, 500) - expected)).toBeLessThan(0.1);
    });
    it(`High-Cut ${slope} dB/Okt.: Flanke ≈ ${slope} dB/Okt.`, () => {
      // Eckfrequenz weit unter Nyquist, damit die Bilinear-Verzerrung die Flanke nicht versteilt.
      const node = new ParametricEqNode('cut', [{ id: 'c', type: 'peaking', freq: 500, q: 0.707 }]);
      node.setBandShape(0, 'lowpass', slope);
      const perOctave = nodeDb(node, 1000) - nodeDb(node, 2000);
      expect(Math.abs(perOctave - slope)).toBeLessThan(0.5);
    });
  }

  it('Kaskade: Butterworth, −3 dB an der Eckfrequenz für jede Steilheit', () => {
    for (const slope of [24, 36, 48]) {
      const m = chainMagnitude([{ type: 'highpass', freq: 1000, q: 0.707, gainDb: 0, slope }], 1000, 48000);
      expect(20 * Math.log10(m)).toBeCloseTo(-3.01, 1);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Monitor = Backend = Bounce = eqMath für nicht-standardmäßige Typen
// ---------------------------------------------------------------------------

const MONITOR_SR = 48000;
const BACKEND_SR = 96000;
const TOL_DB = 0.1;
const AMP = 0.02;

const SHAPED_TYPES: EqBandType[] = DEFAULT_TYPES.slice();
const SHAPED_SLOPES: number[] = DEFAULT_SLOPES.slice();
SHAPED_TYPES[0] = 'highpass'; SHAPED_SLOPES[0] = 36;
SHAPED_TYPES[4] = 'notch';
SHAPED_TYPES[6] = 'allpass';
SHAPED_TYPES[8] = 'tilt';
SHAPED_TYPES[9] = 'lowpass'; SHAPED_SLOPES[9] = 24;
const SHAPED_GAINS = [0, 2, -3, 0, 0, 1.5, 0, -2, 5, 0];

function sine(freq: number, sr: number, frames: number): Float32Array {
  return Float32Array.from({ length: frames }, (_, i) => AMP * Math.sin((2 * Math.PI * freq * i) / sr));
}
function ratioDb(x: ArrayLike<number>, y: ArrayLike<number>, from: number, to: number, stride = 1): number {
  let ex = 0;
  let ey = 0;
  for (let i = from; i < to; i++) { ex += x[i] * x[i]; ey += y[i * stride] * y[i * stride]; }
  return 10 * Math.log10(ey / ex);
}
function shapedMonitorDb(freq: number): number {
  const graph = new V2MonitorGraph(MONITOR_SR, 128);
  expect(graph.setMasterEqBands(SHAPED_GAINS, 0, SHAPED_TYPES, SHAPED_SLOPES)).toBe(true);
  const node = graph.masterEq;
  const x = sine(freq, MONITOR_SR, MONITOR_SR);
  const y = new Float32Array(x.length);
  const port = new AudioPort(node, 'output', 'parity-input');
  node.inputs[0].connections[0] = port;
  for (let s = 0; s < x.length; s += 128) {
    const l = x.slice(s, s + 128);
    port.buffer = [l, l.slice()];
    node.process({ sampleRate: MONITOR_SR, bufferSize: 128, currentTime: s / MONITOR_SR, quantum: 128 });
    y.set((node.outputs[0].buffer as Float32Array[])[0], s);
  }
  return ratioDb(x, y, x.length / 2, x.length);
}
function shapedBackendDb(freq: number): number {
  const proc = withLimiterOff(new BackendMainProcessors(BACKEND_SR));
  const x = sine(freq, BACKEND_SR, BACKEND_SR);
  const out = new Float32Array(x.length * 2);
  const snapshot = { eq: { active: true, parameters: { main: { bands: SHAPED_GAINS, preampDb: 0, types: SHAPED_TYPES, slopes: SHAPED_SLOPES } }, epoch: 1 } };
  const packet = BACKEND_SR / 100;
  for (let s = 0; s < x.length; s += packet) {
    const chunk = new Float32Array(2 * packet);
    for (let i = 0; i < packet; i++) { chunk[2 * i] = x[s + i]; chunk[2 * i + 1] = x[s + i]; }
    out.set(proc.process(new Map([['song', chunk]]), snapshot), 2 * s);
  }
  return ratioDb(x, out, x.length / 2, x.length, 2);
}
function shapedAdapterDb(freq: number): number {
  const adapter = new EqPluginAdapter();
  const parameters: Record<string, number | string> = {};
  EQ_BANDS.forEach((_b, i) => {
    parameters[EQ_GAIN_PARAMS[i]] = SHAPED_GAINS[i];
    parameters[EQ_TYPE_PARAMS[i]] = SHAPED_TYPES[i];
    parameters[EQ_SLOPE_PARAMS[i]] = SHAPED_SLOPES[i];
  });
  adapter.restore({ pluginId: 'eq', state: 'PRO' as never, parameters });
  const x = sine(freq, MONITOR_SR, MONITOR_SR);
  const y = x.slice();
  adapter.process({ channels: [y], sampleRate: MONITOR_SR, timestamp: 0, frameCount: y.length });
  return ratioDb(x, y, x.length / 2, x.length);
}
function shapedExpectedDb(freq: number, sr: number): number {
  const bands: EqBandParams[] = EQ_BANDS.map((d, i) => ({
    type: SHAPED_TYPES[i], freq: d.freq, q: d.q, gainDb: SHAPED_GAINS[i], slope: SHAPED_SLOPES[i], matched: true,
  }));
  return 20 * Math.log10(chainMagnitude(bands, freq, sr));
}

describe('C2: Monitor (48 kHz) = Backend (96 kHz) = Bounce = eqMath für Notch/Allpass/Tilt/Cuts', () => {
  for (const f of [60, 150, 450, 1200, 3000, 9000, 14000]) {
    it(`${f} Hz`, () => {
      expect(Math.abs(shapedMonitorDb(f) - shapedExpectedDb(f, MONITOR_SR))).toBeLessThanOrEqual(TOL_DB);
      expect(Math.abs(shapedBackendDb(f) - shapedExpectedDb(f, BACKEND_SR))).toBeLessThanOrEqual(TOL_DB);
      expect(Math.abs(shapedAdapterDb(f) - shapedExpectedDb(f, MONITOR_SR))).toBeLessThanOrEqual(TOL_DB);
    });
  }
});
