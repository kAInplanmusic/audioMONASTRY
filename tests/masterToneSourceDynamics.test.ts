// masterMONK Input/Low Cut/Tilt und dspMONK Kompressor/Limiter (Betreiber 2026-12-29: Regler anschließen).
import { describe, expect, it } from 'vitest';
import { MASTER_TONE_NEUTRAL, MasterToneStage, masterToneSettings } from '../src/core/dsp/masterTone';
import { masterMainParameters } from '../src/core/dsp/loudnessFollow';
import { SourceDspStage } from '../src/core/dsp/sourceDsp';
import { MasterPluginAdapter } from '../src/plugins/adapters/MasterPluginAdapter';
import { masterBounceSnapshot } from '../src/plugins/bounceSettings';

const SR = 48000, N = 480;
const sine = (hz: number, amp: number, sec: number) => Float32Array.from({ length: Math.round(SR * sec) }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / SR));
const rms = (x: Float32Array, from: number) => { let s = 0; for (let i = from; i < x.length; i++) s += x[i] * x[i]; return Math.sqrt(s / (x.length - from)); };
const peak = (x: Float32Array, from = 0) => { let p = 0; for (let i = from; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };
const db = (r: number) => 20 * Math.log10(r);

function toneDb(hz: number, s: Partial<typeof MASTER_TONE_NEUTRAL>): number {
  const x = sine(hz, 0.1, 0.6), y = Float32Array.from(x), stage = new MasterToneStage(SR);
  for (let i = 0; i < y.length; i += N) stage.process([y.subarray(i, i + N)], N, { ...MASTER_TONE_NEUTRAL, ...s });
  return db(rms(y, SR / 10 * 3) / rms(x, SR / 10 * 3));
}

describe('masterMONK Eingang & Klang', () => {
  it('Input, Low Cut und Tilt treffen ihre Zielwerte', () => {
    expect(toneDb(1000, { inputDb: 6 })).toBeCloseTo(6, 2);
    expect(toneDb(60, { lowCutHz: 60 })).toBeCloseTo(-3, 1);
    expect(toneDb(15, { lowCutHz: 60 })).toBeLessThan(-22);
    expect(toneDb(1000, { lowCutHz: 60 })).toBeCloseTo(0, 2);
    expect(toneDb(1000, { tiltDb: 6 })).toBeCloseTo(0, 1);
    expect(toneDb(40, { tiltDb: 6 })).toBeCloseTo(-6, 1);
    expect(toneDb(15000, { tiltDb: 6 })).toBeCloseTo(6, 0);
    expect(toneDb(40, { tiltDb: -6 })).toBeCloseTo(6, 1);
  });

  it('neutral ist bitgleich, Umschalten knackt nicht und kehrt exakt zurück', () => {
    const x = sine(200, 0.4, 1), y = Float32Array.from(x), stage = new MasterToneStage(SR);
    stage.process([y], y.length, MASTER_TONE_NEUTRAL);
    expect(y).toEqual(x);
    for (let i = 0, b = 0; i < y.length; i += N, b++) {
      stage.process([y.subarray(i, i + N)], N, b >= 20 && b < 50 ? { inputDb: -6, lowCutHz: 100, tiltDb: 5 } : MASTER_TONE_NEUTRAL);
    }
    let jump = 0;
    for (let i = 1; i < y.length; i++) jump = Math.max(jump, Math.abs(y[i] - y[i - 1]));
    // Größter Schritt des ungestörten Sinus: 0,4·2π·200/48000 = 0,0105.
    expect(jump).toBeLessThan(0.0135);
    expect(y.subarray(SR * 0.9)).toEqual(x.subarray(SR * 0.9));
  });

  it('klemmt Eingaben, heilt sich nach NaN selbst und ist bei masterMONK aus neutral', () => {
    expect(masterToneSettings(true, { input_gain: 99, highpass_freq: 5, tilt_gain: Number.NaN })).toEqual({ inputDb: 12, lowCutHz: 10, tiltDb: 0 });
    expect(masterToneSettings(false, { input_gain: 6 })).toBe(MASTER_TONE_NEUTRAL);
    expect(masterMainParameters({ masterMe: { input_gain: 2, strength: 50 }, backendMain: { gain: 0.5 } })).toEqual({ gain: 0.5, rack: { input_gain: 2 } });
    const stage = new MasterToneStage(SR), bad = new Float32Array(N).fill(Number.NaN), ok = sine(440, 0.1, 0.01);
    const s = { inputDb: 1, lowCutHz: 40, tiltDb: 2 };
    stage.process([bad], N, s); stage.process([ok], N, s);
    expect(ok.every(Number.isFinite)).toBe(true);
    expect(peak(ok)).toBeGreaterThan(0.05);
  });

  it('Export: der Session-Stand erreicht den Master-Adapter und klingt wie die gemeinsame Stufe', () => {
    const me = { input_gain: 3, highpass_freq: 50, tilt_gain: -4, attack: 12, release: 90, limiter_threshold: -1, strength: 100 };
    const snapshot = masterBounceSnapshot({ masterMe: me })!;
    expect(snapshot.parameters).toMatchObject({ input_gain: 3, highpass_freq: 50, tilt_gain: -4, attack: 12, release: 90 });
    const adapter = new MasterPluginAdapter();
    adapter.restore(snapshot); adapter.prepare(SR);
    const x = sine(80, 0.1, 0.5), out = Float32Array.from(x), want = Float32Array.from(x), stage = new MasterToneStage(SR), L = adapter.lookaheadSamples;
    for (let i = 0; i < x.length; i += N) {
      adapter.process({ sampleRate: SR, channels: [out.subarray(i, i + N)] } as never);
      stage.process([want.subarray(i, i + N)], N, masterToneSettings(true, me));
    }
    let d = 0;
    for (let i = L; i < x.length; i++) d = Math.max(d, Math.abs(out[i] - want[i - L]));
    expect(d).toBeLessThan(1e-6);
  });
});

function runSource(x: Float32Array, params: Record<string, unknown>, blockSize = N): Float32Array {
  const stage = new SourceDspStage('t', SR), out = new Float32Array(x.length);
  for (let i = 0; i + blockSize <= x.length; i += blockSize) {
    const l = x.slice(i, i + blockSize), r = x.slice(i, i + blockSize), y = stage.process([l, r], blockSize, 1, params, i / SR);
    out.set(y[0].subarray(0, blockSize), i);
    expect(l).toEqual(x.slice(i, i + blockSize)); // Quellpuffer bleibt unberührt
  }
  return out;
}

describe('dspMONK Kompressor und Limiter je Quelle', () => {
  it('aus = bitgleich; Kompressor folgt Threshold, Ratio und Makeup', () => {
    const x = sine(1000, 1, 1);
    expect(runSource(x, { compOn: false, limOn: false })).toEqual(x);
    // 0 dBFS über Threshold −20 bei 4:1 → 15 dB Absenkung (Spitzenmessung, Ripple < 1 dB), + 6 dB Makeup.
    const y = runSource(x, { compOn: true, compThreshold: -20, compRatio: 4, compMakeup: 0 });
    expect(db(peak(y, SR / 2))).toBeGreaterThan(-15.3);
    expect(db(peak(y, SR / 2))).toBeLessThan(-13.5);
    const m = runSource(x, { compOn: true, compThreshold: -20, compRatio: 4, compMakeup: 6 });
    expect(db(peak(m, SR / 2) / peak(y, SR / 2))).toBeCloseTo(6, 1);
    const quiet = sine(1000, 0.05, 0.5);
    expect(runSource(quiet, { compOn: true, compThreshold: -20, compRatio: 4 })).toEqual(quiet);
  });

  it('Limiter hält das Ceiling ab der ersten Spitze, ohne Latenz und unabhängig von der Blockgröße', () => {
    const x = sine(1000, 0.2, 1);
    for (let i = SR / 2; i < x.length; i++) x[i] *= 5; // Sprung auf 0 dBFS
    const p = { limOn: true, limThreshold: -6, limRatio: 20, limCeiling: -3 };
    const y = runSource(x, p);
    expect(peak(y, SR / 10)).toBeLessThanOrEqual(10 ** (-3 / 20) + 1e-6);
    expect(peak(y, SR / 10 * 6)).toBeGreaterThan(0.4);
    expect(y.subarray(0, SR / 2)).toEqual(x.subarray(0, SR / 2)); // unter der Schwelle unverändert und nicht verschoben
    let d = 0;
    const z = runSource(x, p, 128);
    for (let i = 0; i < 128 * Math.floor(x.length / 128); i++) d = Math.max(d, Math.abs(y[i] - z[i]));
    expect(d).toBe(0);
  });
});
