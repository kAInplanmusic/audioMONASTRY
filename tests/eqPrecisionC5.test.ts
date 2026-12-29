/**
 * TODO 2.4 C5: Präzision der EQ-Kette bei extremer Güte (Q 18) und tiefen
 * Frequenzen (20–40 Hz) bei 48/96 kHz – Worklet (`eqProcessor`), Monitor-Knoten
 * (`ParametricEqNode`) und Backend-Main-EQ (`BackendMainProcessors`).
 *
 * Referenz: dieselben RBJ-Koeffizienten (`shared/eqMath.ts`) als DF2T in Float64
 * auf demselben Float32-Eingang. Gemessen wird
 *  - Rauschen/Fehler = RMS(Implementierung − Referenz) in dBFS (Grenze −120 dBFS),
 *  - Frequenzgang-Abweichung des eingeschwungenen Sinus gegen den analytischen
 *    Betrag (Grenze 0,01 dB),
 *  - Drift: Fehler der letzten Sekunde nicht größer als der der zweiten.
 * Zum Vergleich ein DF2T mit Float32-Koeffizienten und -Zustand: dessen Fehler liegt
 * deutlich über −120 dBFS – Float64-Zustand/-Koeffizienten sind also notwendig.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { EQ_BANDS } from '../shared/eqBands';
import { bandStageCoefficients, chainMagnitude, type EqBandParams } from '../shared/eqMath';
import { ParametricEqNode } from '../src/core/audio/nodes/processingNodes';
import { AudioPort } from '../src/core/audio/AudioGraph';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

type Port = { onmessage: ((e: { data: unknown }) => void) | null; postMessage: () => void };
type Proc = { port: Port; process(i: Float32Array[][], o: Float32Array[][]): boolean };
let EqProcessor: new () => Proc;
const g = globalThis as unknown as Record<string, unknown>;

beforeAll(async () => {
  g.sampleRate = 48000;
  g.currentFrame = 0;
  g.AudioWorkletProcessor = class { port: Port = { onmessage: null, postMessage: () => {} }; };
  g.registerProcessor = () => {};
  ({ EqProcessor } = (await import('../src/audio/worklets/eqProcessor')) as never);
});

const AMP = 0.5;
// Q 18 bei +12 dB: Polgüte ≈ 36, Zeitkonstante bei 20 Hz ≈ 0,6 s – 8 s Laufzeit, Auswertung der letzten Sekunde.
const SECONDS = 8;
const BLOCK = 128;

function sine(freq: number, sr: number): Float32Array {
  return Float32Array.from({ length: sr * SECONDS }, (_, i) => AMP * Math.sin((2 * Math.PI * freq * i) / sr));
}

/** DF2T-Referenz über alle Stufen; `f32` rundet Koeffizienten, Zustand und Ausgang auf Float32. */
function reference(x: Float32Array, stages: number[][], f32: boolean): Float64Array {
  const r = f32 ? Math.fround : (v: number) => v;
  const co = stages.map((c) => c.map(r));
  const z = stages.map(() => [0, 0]);
  const y = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let s = x[i];
    for (let k = 0; k < co.length; k++) {
      const [b0, b1, b2, a1, a2] = co[k];
      const out = r(b0 * s + z[k][0]);
      z[k][0] = r(b1 * s - a1 * out + z[k][1]);
      z[k][1] = r(b2 * s - a2 * out);
      s = out;
    }
    y[i] = s;
  }
  return y;
}

function errorDbfs(a: ArrayLike<number>, b: ArrayLike<number>, from: number, to: number): number {
  let e = 0;
  for (let i = from; i < to; i++) { const d = a[i] - b[i]; e += d * d; }
  return 10 * Math.log10(Math.max(1e-30, e / (to - from)));
}
function gainDb(x: ArrayLike<number>, y: ArrayLike<number>, from: number, to: number): number {
  let ex = 0, ey = 0;
  for (let i = from; i < to; i++) { ex += x[i] * x[i]; ey += y[i] * y[i]; }
  return 10 * Math.log10(ey / ex);
}

function runWorklet(band: EqBandParams, sr: number, x: Float32Array): Float32Array {
  g.sampleRate = sr;
  const p = new EqProcessor();
  const bands = EQ_BANDS.map(() => ({ type: 'peaking', freq: 1000, q: 1, gain: 0 }));
  bands[0] = { type: band.type, freq: band.freq, q: band.q, gain: band.gainDb, slope: band.slope } as never;
  p.port.onmessage!({ data: { bands } });
  const y = new Float32Array(x.length);
  for (let s = 0; s < x.length; s += BLOCK) {
    const inB = x.subarray(s, s + BLOCK);
    p.process([[inB]], [[y.subarray(s, s + BLOCK)]]);
  }
  return y;
}

function runNode(band: EqBandParams, sr: number, x: Float32Array): Float32Array {
  const node = new ParametricEqNode('c5', [{ id: 'b0', type: band.type, freq: band.freq, q: band.q, slope: band.slope }]);
  node.setBandQ(0, band.q);
  node.setBandGain('b0', band.gainDb);
  const port = new AudioPort(node, 'output', 'c5-in');
  node.inputs[0].connections[0] = port;
  const y = new Float32Array(x.length);
  for (let s = 0; s < x.length; s += BLOCK) {
    port.buffer = [x.slice(s, s + BLOCK)];
    node.process({ sampleRate: sr, bufferSize: BLOCK, currentTime: s / sr, quantum: BLOCK });
    y.set((node.outputs[0].buffer as Float32Array[])[0], s);
  }
  return y;
}

/** Backend-Main: eqMONK-Band 0 (SSOT-Frequenz) auf Glocke/Q 18 umgestellt. */
function runBackend(band: EqBandParams, sr: number, x: Float32Array): Float32Array {
  const proc = withLimiterOff(new BackendMainProcessors(sr));
  const types = EQ_BANDS.map((b) => b.type); types[0] = band.type;
  const qs = EQ_BANDS.map((b) => b.q); qs[0] = band.q;
  const bandsDb = EQ_BANDS.map(() => 0); bandsDb[0] = band.gainDb;
  const snapshot = { eq: { active: true, parameters: { main: { bands: bandsDb, qs, types } }, epoch: 1 } };
  const packet = sr / 100;
  const y = new Float32Array(x.length);
  for (let s = 0; s < x.length; s += packet) {
    const chunk = new Float32Array(packet * 2);
    for (let i = 0; i < packet; i++) { chunk[2 * i] = x[s + i]; chunk[2 * i + 1] = x[s + i]; }
    const out = proc.process(new Map([['song', chunk]]), snapshot);
    for (let i = 0; i < packet; i++) y[s + i] = out[2 * i];
  }
  return y;
}

interface Case { name: string; band: EqBandParams; sr: number; impl: 'worklet' | 'node' | 'backend' }
const cases: Case[] = [];
for (const sr of [48000, 96000]) {
  for (const freq of [20, 30, 40]) for (const gainDbV of [12, -12]) for (const impl of ['worklet', 'node'] as const) {
    cases.push({ name: `${impl} ${sr / 1000} kHz peaking ${freq} Hz Q18 ${gainDbV > 0 ? '+' : ''}${gainDbV} dB`, band: { type: 'peaking', freq, q: 18, gainDb: gainDbV }, sr, impl });
  }
  for (const impl of ['worklet', 'node'] as const) {
    cases.push({ name: `${impl} ${sr / 1000} kHz highpass 20 Hz 48 dB/Okt.`, band: { type: 'highpass', freq: 20, q: 0.707, gainDb: 0, slope: 48 }, sr, impl });
    cases.push({ name: `${impl} ${sr / 1000} kHz lowshelf 20 Hz +12 dB`, band: { type: 'lowshelf', freq: 20, q: 1, gainDb: 12 }, sr, impl });
  }
  for (const gainDbV of [12, -12]) cases.push({ name: `backend ${sr / 1000} kHz peaking ${EQ_BANDS[0].freq} Hz Q18 ${gainDbV > 0 ? '+' : ''}${gainDbV} dB`, band: { type: 'peaking', freq: EQ_BANDS[0].freq, q: 18, gainDb: gainDbV }, sr, impl: 'backend' });
}

const report: string[] = [];

describe('C5: EQ-Präzision bei Q 18 und 20–40 Hz (Float64-Koeffizienten/-Zustand)', () => {
  for (const c of cases) {
    it(c.name, () => {
      // Messfrequenz: Bandfrequenz (Glocke) bzw. 40 Hz (Cut/Shelf, im Durchlass bzw. Übergang).
      const f = c.band.type === 'peaking' ? c.band.freq : 40;
      const x = sine(f, c.sr);
      const stages = bandStageCoefficients(c.band, c.sr).map((s) => [...s]);
      const ref64 = reference(x, stages, false);
      const ref32 = reference(x, stages, true);
      const y = c.impl === 'worklet' ? runWorklet(c.band, c.sr, x) : c.impl === 'node' ? runNode(c.band, c.sr, x) : runBackend(c.band, c.sr, x);
      const sr = c.sr;
      const last = [7 * sr, 8 * sr] as const;
      const noise = errorDbfs(y, ref64, ...last);
      const noiseEarly = errorDbfs(y, ref64, 2 * sr, 3 * sr);
      const noise32 = errorDbfs(ref32, ref64, ...last);
      const dev = Math.abs(gainDb(x, y, ...last) - 20 * Math.log10(chainMagnitude([c.band], f, sr)));
      report.push(`${c.name}: Fehler ${noise.toFixed(1)} dBFS (Float32-Zustand ${noise32.toFixed(1)} dBFS), Δ ${dev.toExponential(1)} dB`);
      expect(noise).toBeLessThan(-120);
      expect(noise).toBeLessThanOrEqual(noiseEarly + 3); // keine Drift über die Laufzeit
      expect(dev).toBeLessThan(0.01);
      // Float32-Zustand wäre hier messbar schlechter (Begründung für Float64).
      if (c.band.type === 'peaking') expect(noise32).toBeGreaterThan(noise + 10);
    });
  }

  it('Worklet: Gain/Frequenz/Güte bleiben Float64 (keine Float32-Rundung der Parameter), Q 18 wird nicht auf 12 gekappt', () => {
    g.sampleRate = 48000;
    const p = new EqProcessor() as unknown as { bandGain: Float64Array; bandFreq: Float64Array; bandQ: Float64Array; port: Port };
    const bands = EQ_BANDS.map(() => ({ type: 'peaking', freq: 1000, q: 1, gain: 0 }));
    bands[0] = { type: 'peaking', freq: 33.3, q: 18, gain: 3.3 };
    p.port.onmessage!({ data: { bands } });
    expect(p.bandGain).toBeInstanceOf(Float64Array);
    expect(p.bandFreq[0]).toBe(33.3);
    expect(p.bandGain[0]).toBe(3.3);
    expect(p.bandQ[0]).toBe(18);
  });

  it('Messprotokoll', () => {
    // Werte für TODO.md (C5); kein Prüfkriterium.
    console.info(report.join('\n'));
    expect(report.length).toBe(cases.length);
  });
});
