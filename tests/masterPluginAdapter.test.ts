import { describe, expect, it } from 'vitest';

import { MasterPluginAdapter } from '../src/plugins/adapters/MasterPluginAdapter';
import type { PluginParameterValue } from '../src/plugins/plugin_interface';
import type { PluginState } from '../src/plugins/types';

type Params = Record<string, PluginParameterValue['value']>;

function make(params: Params = {}, state: PluginState = 'PRO'): MasterPluginAdapter {
  const a = new MasterPluginAdapter();
  a.restore({ pluginId: 'master', state, parameters: params });
  return a;
}

/** Verarbeitet in Bloecken von 128 Frames (wie ein Render-Quantum). */
function run(a: MasterPluginAdapter, channels: Float32Array[], sampleRate: number): Float32Array[] {
  const out = channels.map((c) => c.slice());
  const len = out[0].length;
  for (let off = 0; off < len; off += 128) {
    const n = Math.min(128, len - off);
    a.process({ channels: out.map((c) => c.subarray(off, off + n)), sampleRate, timestamp: 0, frameCount: n });
  }
  return out;
}

const dbToLin = (db: number) => Math.pow(10, db / 20);

describe('masterMONK Lookahead-Limiter', () => {
  it.each([48000, 96000])('gemeldete Latenz = gemessene Impulsverzoegerung bei %i Hz', (sr) => {
    const a = make();
    const imp = new Float32Array(2048);
    imp[100] = 0.5;
    const [out] = run(a, [imp], sr);
    const peakAt = out.reduce((best, v, i) => (Math.abs(v) > Math.abs(out[best]) ? i : best), 0);
    expect(peakAt - 100).toBe(a.manifest.latencySamples);
    expect(a.manifest.latencySamples).toBe(sr === 48000 ? 240 : 480);
    expect(out[peakAt]).toBeCloseTo(0.5, 6);
  });

  it('Ausgang ueberschreitet das Ceiling nie (heisser Sinus + Transienten)', () => {
    const sr = 48000;
    const ceilingDb = -1;
    const a = make({ limiter_threshold: ceilingDb, gain: 2 });
    const n = sr;
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      l[i] = 0.9 * Math.sin((2 * Math.PI * 997 * i) / sr);
      r[i] = 0.7 * Math.sin((2 * Math.PI * 61 * i) / sr);
      if (i % 4800 === 0) { l[i] = 1; r[i] = -1; }
    }
    const out = run(a, [l, r], sr);
    const ceil = dbToLin(ceilingDb);
    for (const ch of out) for (let i = 0; i < n; i++) expect(Math.abs(ch[i])).toBeLessThanOrEqual(ceil + 1e-7);
  });

  it('Lookahead begrenzt eine Spitze per Gain, nicht per Clipping', () => {
    const sr = 48000;
    const a = make({ limiter_threshold: -6 });
    const x = new Float32Array(4000);
    for (let i = 0; i < x.length; i++) x[i] = (i >= 1000 ? 1 : 0.1) * Math.sin(i / 7);
    const [out] = run(a, [x], sr);
    const D = a.manifest.latencySamples;
    // Gain ist beim Eintreffen der lauten Passage bereits (fast) unten.
    const ratio = Math.abs(out[1000 + D + 10]) / Math.max(1e-9, Math.abs(x[1010]));
    expect(ratio).toBeLessThan(dbToLin(-6) * 1.05);
  });

  it('L und R bekommen identischen Gain (stereo-verkoppelt)', () => {
    const sr = 48000;
    const a = make({ limiter_threshold: -6 });
    const n = 9600;
    const l = new Float32Array(n);
    const r = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const env = i < 4800 ? 1 : 0.05; // laut, dann leise → Release laeuft
      l[i] = env * Math.sin(i / 9);
      r[i] = 0.01 * Math.sin(i / 9);
    }
    const out = run(a, [l, r], sr);
    const D = a.manifest.latencySamples;
    for (let i = D; i < n; i++) {
      const src = i - D;
      if (Math.abs(r[src]) < 1e-3) continue;
      const gR = out[1][i] / r[src];
      if (Math.abs(out[0][i]) < dbToLin(-6) - 1e-6 && Math.abs(l[src]) > 1e-3) {
        expect(out[0][i] / l[src]).toBeCloseTo(gR, 5);
      }
      expect(gR).toBeLessThanOrEqual(1 + 1e-6);
    }
    // R wird nur durch L gedaempft und ist waehrend der lauten Phase konstant.
    const gMid1 = out[1][2000 + D] / r[2000];
    const gMid2 = out[1][4000 + D] / r[4000];
    expect(gMid1).toBeCloseTo(gMid2, 4);
    expect(gMid1).toBeLessThan(0.6);
  });

  it('Release-Zeit in ms ist bei 48 und 96 kHz gleich', () => {
    const releaseMs = (sr: number): number => {
      const a = make({ limiter_threshold: -6, release: 100 });
      const n = Math.round(sr * 0.6);
      const loudEnd = Math.round(sr * 0.1);
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = i < loudEnd ? 1 : 0.01;
      const [out] = run(a, [x], sr);
      const D = a.manifest.latencySamples;
      // Zeit bis Gain wieder 90 % der Strecke von Ceiling-Gain zu 1 erreicht hat.
      const gMin = dbToLin(-6);
      const thr = gMin + 0.9 * (1 - gMin);
      for (let i = loudEnd + D; i < n; i++) {
        if (out[i] / 0.01 >= thr) return ((i - D - loudEnd) / sr) * 1000;
      }
      return Infinity;
    };
    const r48 = releaseMs(48000);
    const r96 = releaseMs(96000);
    expect(Number.isFinite(r48)).toBe(true);
    expect(Math.abs(r48 - r96)).toBeLessThan(r48 * 0.03 + 0.2);
  });

  it('OFF ist bitgenauer Bypass ohne Latenz', () => {
    const a = make({ limiter_threshold: -6, gain: 2 }, 'OFF');
    const x = Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 3) * 1.3);
    const [out] = run(a, [x.slice()], 96000);
    expect(Array.from(out)).toEqual(Array.from(x));
    expect(a.manifest.latencySamples).toBe(0);
  });

  it('meldet Latenz wieder nach OFF → PRO und startet mit leerem Ring', () => {
    const a = make({}, 'OFF');
    a.setState('PRO');
    const [out] = run(a, [new Float32Array(300).fill(0.25)], 48000);
    expect(a.manifest.latencySamples).toBe(240);
    expect(out[239]).toBe(0);
    expect(out[240]).toBeCloseTo(0.25, 6);
  });

  describe('strength', () => {
    const sr = 48000;
    function steadyPeak(strength: number | undefined): number {
      const params: Params = { limiter_threshold: -6 };
      if (strength !== undefined) params.strength = strength;
      const a = make(params);
      const x = new Float32Array(sr / 2);
      for (let i = 0; i < x.length; i++) x[i] = 0.4 * Math.sin((2 * Math.PI * 100 * i) / sr);
      const [out] = run(a, [x], sr);
      // eingeschwungener Bereich (letzte 100 ms) am Ausgang
      let peak = 0;
      for (let i = x.length - 4800; i < x.length; i++) peak = Math.max(peak, Math.abs(out[i]));
      return peak;
    }

    it('Vorgabe (ohne strength) = volle Reduktion wie bisher', () => {
      expect(steadyPeak(undefined)).toBeCloseTo(steadyPeak(100), 6);
    });

    it('strength 0 = keine Reduktion unterhalb des Ceilings, darueber harte Sicherung', () => {
      const a = make({ limiter_threshold: 0, strength: 0, gain: 1 });
      const x = new Float32Array(4096).fill(0.9);
      const [out] = run(a, [x], sr);
      expect(out[4000]).toBeCloseTo(0.9, 6); // 0.9 < Ceiling 1.0 -> unveraendert
      const b = make({ limiter_threshold: -6, strength: 0 });
      const [outB] = run(b, [new Float32Array(4096).fill(0.9)], sr);
      expect(outB[4000]).toBeCloseTo(dbToLin(-6), 6); // nur der harte Clamp greift
    });

    it('strength skaliert die Gain-Reduktion: g = 1 - s*(1 - g_lim)', () => {
      const ceiling = dbToLin(-6);
      const level = 0.8; // Gleichanteil: g_lim = ceiling/level; Restspitze fängt der harte Clamp
      const gLim = ceiling / level;
      for (const s of [25, 50, 75]) {
        const a = make({ limiter_threshold: -6, strength: s, release: 300 });
        const [out] = run(a, [new Float32Array(8192).fill(level)], sr);
        const expected = Math.min(ceiling, level * (1 - (s / 100) * (1 - gLim)));
        expect(out[8000]).toBeCloseTo(expected, 4);
      }
      // mehr Stärke -> mindestens so viel Reduktion; Ceiling wird nie überschritten
      expect(steadyPeak(30)).toBeGreaterThanOrEqual(steadyPeak(90) - 1e-6);
      expect(steadyPeak(30)).toBeLessThanOrEqual(dbToLin(-6) + 1e-6);
    });
  });
});

describe('masterMONK True-Peak-Ceiling und Lautheitsziel', () => {
  const sine = (len: number, sr: number, f: number, amp: number, phase = 0) => {
    const x = new Float32Array(len);
    for (let i = 0; i < len; i++) x[i] = amp * Math.sin((2 * Math.PI * f * i) / sr + phase);
    return x;
  };
  /** Analytischer True-Peak einer fs/4-Sinusfolge: Amplitude aus zwei Nachbarsamples. */
  const fs4Amp = (x: Float32Array, from: number) => {
    let m = 0;
    for (let i = from; i < x.length - 1; i++) m = Math.max(m, Math.hypot(x[i], x[i + 1]));
    return m;
  };

  it('fs/4-Sinus bei 45°: Zwischenwert-Spitze wird auf das dBTP-Ceiling gehalten (±0,1 dB)', () => {
    const sr = 48000;
    const x = sine(sr, sr, sr / 4, 1, Math.PI / 4); // Samples ±0,707, True-Peak 1,0
    const a = make({ limiter_threshold: -1 });
    const [out] = run(a, [x], sr);
    const tpDb = 20 * Math.log10(fs4Amp(out, sr / 2));
    expect(tpDb).toBeLessThanOrEqual(-1 + 0.1);
    expect(tpDb).toBeGreaterThanOrEqual(-1 - 0.1);
    // Ein reiner Sample-Peak-Limiter hätte nichts getan (0,707 < Ceiling 0,891).
    expect(Math.max(...out.subarray(sr / 2))).toBeLessThan(0.707 * dbToLin(-0.5));
  });

  it('Latenz unverändert: True-Peak-FIR liegt im bestehenden Lookahead', () => {
    const a = make({ target_loudness: -14 });
    a.prepare(48000);
    expect(a.manifest.latencySamples).toBe(240);
    a.prepare(96000);
    expect(a.manifest.latencySamples).toBe(480);
  });

  it('LUFS: 1 kHz −20 dBFS Sinus (ein Kanal) ≈ −23,0 LUFS', () => {
    const sr = 48000;
    const a = make({ limiter_threshold: 0 });
    run(a, [sine(sr * 5, sr, 1000, dbToLin(-20))], sr);
    expect(a.momentaryLufs).toBeCloseTo(-23.0, 1);
    expect(Math.abs(a.shortTermLufs + 23.0)).toBeLessThan(0.1);
    expect(Math.abs(a.integratedLufs + 23.0)).toBeLessThan(0.1);
  });

  it('Integrated-Gating: Stille-Anteile senken den Wert nicht', () => {
    const sr = 48000;
    const a = make({ limiter_threshold: 0 });
    // Übergangsblöcke (teils Sinus) zählen normgemäß mit → lange Abschnitte.
    const x = new Float32Array(sr * 40);
    x.set(sine(sr * 20, sr, 1000, dbToLin(-20)), 0);
    for (let i = sr * 20; i < x.length; i++) x[i] = 1e-6 * Math.sin(i); // ≈ −120 dBFS
    run(a, [x], sr);
    expect(Math.abs(a.integratedLufs + 23.0)).toBeLessThan(0.15);
  });

  it('Make-up konvergiert zum Ziel, glatt (≤ 2 dB/s) und begrenzt auf ±12 dB', () => {
    const sr = 48000;
    const a = make({ target_loudness: -17, loudness_follow: true, limiter_threshold: 0 });
    const block = new Float32Array(128);
    let prev = 0;
    let maxStep = 0;
    let phase = 0;
    for (let n = 0; n < (sr * 12) / 128; n++) {
      for (let i = 0; i < 128; i++) block[i] = dbToLin(-20) * Math.sin(phase++ * 2 * Math.PI * 1000 / sr);
      a.process({ channels: [block], sampleRate: sr, timestamp: 0, frameCount: 128 });
      maxStep = Math.max(maxStep, Math.abs(a.makeupGainDb - prev));
      prev = a.makeupGainDb;
    }
    expect(a.makeupGainDb).toBeCloseTo(6, 1); // −23 → −17 LUFS
    expect(maxStep).toBeLessThanOrEqual((2 * 128) / sr + 1e-9);
    // Ausgangspegel ≈ −14 dBFS Sinus (−20 + 6 dB), kein Limiting bei 0 dBTP.
    expect(Math.max(...block)).toBeCloseTo(dbToLin(-14), 2);

    const b = make({ target_loudness: -5, loudness_follow: 1, limiter_threshold: 0 });
    run(b, [sine(sr * 20, sr, 1000, dbToLin(-40))], sr);
    expect(b.makeupGainDb).toBe(12);
  });

  it('loudness_follow aus (Vorgabe): kein Make-up trotz gesetztem Ziel, Ausgabe bitgleich, Messung läuft', () => {
    const sr = 48000;
    const x = sine(sr * 4, sr, 440, 0.05);
    for (const params of [{ target_loudness: -8 } as Params, { target_loudness: -8, loudness_follow: false }, { target_loudness: -8, loudness_follow: 0 }]) {
      const a = make(params);
      const [out] = run(a, [x], sr);
      expect(a.makeupGainDb).toBe(0);
      expect(Number.isFinite(a.shortTermLufs)).toBe(true);
      for (let i = 240; i < x.length; i++) expect(out[i]).toBe(x[i - 240]);
    }
  });

  it('ohne target_loudness: Ausgabe bitgleich zum Pfad ohne Lautheitsmessung-Einfluss (kein Make-up)', () => {
    const sr = 48000;
    const x = sine(sr, sr, 440, 0.5);
    const a = make();
    const [out] = run(a, [x], sr);
    expect(a.makeupGainDb).toBe(0);
    for (let i = 240; i < x.length; i++) expect(out[i]).toBe(x[i - 240]);
  });
});
