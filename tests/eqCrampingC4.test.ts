/**
 * TODO 2.4 C4: Cramping nahe Nyquist. Messung gegen den analogen RBJ-Prototyp
 * (Glocke (s² + s·A/Q + 1)/(s² + s/(A·Q) + 1), Shelves entsprechend) auf
 * 20 Hz–20 kHz, Backend 96 kHz und Monitor 48 kHz, plus Aliasing-Messung mit
 * `src/core/dsp/aliasingMeasure.ts` (der EQ ist linear: kein Aliasing).
 *
 * Befund: Der RBJ-Entwurf weicht bei 96 kHz für die 20-kHz-Glocke um bis zu
 * 1,44 dB ab (bei 48 kHz bis ~7 dB) – über der 1-dB-Schwelle. Deshalb gibt es den
 * optionalen matched-Entwurf (Vicanek) für Glocken (`design: 'matched'`), ohne
 * Oversampling und ohne Latenz. Standard bleibt RBJ (bitgleich).
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS } from '../shared/eqBands';
import { biquadCoefficients, biquadMagnitude, clampShelfSlope, type EqBandParams } from '../shared/eqMath';
import { ALIAS_TEST_N, aliasTestFrequency, aliasTestSample, aliasToSignalDb } from '../src/core/dsp/aliasingMeasure';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { ParametricEqNode } from '../src/core/audio/nodes/processingNodes';
import { AudioPort } from '../src/core/audio/AudioGraph';

function analog(band: EqBandParams, f: number, sr: number): number {
  const a = Math.pow(10, band.gainDb / 40);
  const w = f / Math.min(band.freq, sr / 2 * 0.999);
  if (band.type === 'peaking') return Math.hypot(1 - w * w, (w * a) / band.q) / Math.hypot(1 - w * w, w / (a * band.q));
  const s = clampShelfSlope(band.type, band.q, band.gainDb);
  const iq = Math.sqrt((a + 1 / a) * (1 / s - 1) + 2), sa = Math.sqrt(a);
  if (band.type === 'highshelf') return (a * Math.hypot(1 - a * w * w, sa * iq * w)) / Math.hypot(a - w * w, sa * iq * w);
  return (a * Math.hypot(a - w * w, sa * iq * w)) / Math.hypot(1 - a * w * w, sa * iq * w);
}

function maxDeviationDb(band: EqBandParams, sr: number): number {
  const co = biquadCoefficients(band, sr);
  let worst = 0;
  for (let k = 0; k <= 400; k++) {
    const f = 20 * Math.pow(1000, k / 400);
    worst = Math.max(worst, Math.abs(20 * Math.log10(biquadMagnitude(co, f, sr)) - 20 * Math.log10(analog(band, f, sr))));
  }
  return worst;
}

/** SSOT-Bänder plus 20-kHz-Glocke (äußerste einstellbare Frequenz, größte Abweichung). */
const ssotCases = (q?: number): EqBandParams[] => [...EQ_BANDS, { freq: 20000, q: 1, type: 'peaking' as const }].flatMap((b) => [12, -12].map((gainDb) => ({ type: b.type, freq: b.freq, q: q ?? b.q, gainDb })));

describe('C4: Cramping nahe Nyquist (Messung gegen analogen Prototyp)', () => {
  it('Messung RBJ: Backend 96 kHz über 1 dB (20-kHz-Glocke), Monitor 48 kHz deutlich darüber', () => {
    const at = (sr: number) => Math.max(...ssotCases().concat(ssotCases(18).filter((b) => b.type === 'peaking')).map((b) => maxDeviationDb(b, sr)));
    const be = at(96000), mon = at(48000);
    console.info(`C4 RBJ max. Abweichung: 96 kHz ${be.toFixed(2)} dB, 48 kHz ${mon.toFixed(2)} dB`);
    expect(be).toBeGreaterThan(1);
    expect(mon).toBeGreaterThan(5);
    // Bänder bis 12 kHz (Shelves) bei 96 kHz unter 1 dB.
    for (const b of ssotCases().filter((x) => x.freq <= 12000)) expect(maxDeviationDb(b, 96000)).toBeLessThan(1);
  });

  it('matched-Entwurf: alle SSOT-Glocken ±12 dB (Spec-Güte und Q 18) bei 96 kHz ≤ 0,3 dB, bei 48 kHz ≤ 1,5 dB', () => {
    const peaks = ssotCases().concat(ssotCases(18)).filter((b) => b.type === 'peaking');
    let be = 0, mon = 0;
    for (const b of peaks) {
      be = Math.max(be, maxDeviationDb({ ...b, matched: true }, 96000));
      mon = Math.max(mon, maxDeviationDb({ ...b, matched: true }, 48000));
      expect(maxDeviationDb({ ...b, matched: true }, 96000)).toBeLessThanOrEqual(maxDeviationDb(b, 96000) + 1e-9);
    }
    console.info(`C4 matched max. Abweichung: 96 kHz ${be.toFixed(3)} dB, 48 kHz ${mon.toFixed(3)} dB`);
    expect(be).toBeLessThanOrEqual(0.3);
    expect(mon).toBeLessThanOrEqual(1.5);
  });

  it('matched-Entwurf: stabil, 0 dB exakt flach, tiefe Frequenzen/Q 18 nicht schlechter als RBJ', () => {
    for (const sr of [48000, 96000]) for (const freq of [20, 40, 1000, 16000, 20000]) for (const q of [0.1, 0.707, 18]) for (const gainDb of [-24, -0.1, 0.1, 24]) {
      const co = biquadCoefficients({ type: 'peaking', freq, q, gainDb, matched: true }, sr);
      expect(co.every(Number.isFinite)).toBe(true);
      expect(Math.abs(co[4])).toBeLessThan(1);
      expect(Math.abs(co[3])).toBeLessThan(1 + co[4]);
      expect(maxDeviationDb({ type: 'peaking', freq, q, gainDb, matched: true }, sr)).toBeLessThanOrEqual(maxDeviationDb({ type: 'peaking', freq, q, gainDb }, sr) + 1e-3); // numerisch gleichwertig
    }
    expect(biquadCoefficients({ type: 'peaking', freq: 16000, q: 1, gainDb: 0, matched: true }, 96000)).toEqual(biquadCoefficients({ type: 'peaking', freq: 16000, q: 1, gainDb: 0 }, 96000));
  });

  it('Backend-Main 96 kHz: eqMONK `design: matched` folgt dem Prototyp bei 23 kHz (16-kHz-Glocke +12 dB)', () => {
    const sr = 96000, f = 23000, packet = sr / 100;
    const band: EqBandParams = { type: 'peaking', freq: 16000, q: 1.41, gainDb: 12 };
    const measure = (design?: string) => {
      const proc = new BackendMainProcessors(sr);
      const gains = EQ_BANDS.map(() => 0); gains[9] = 12;
      const snapshot = { eq: { active: true, epoch: 1, parameters: { main: { bands: gains, qs: EQ_BANDS.map((b) => b.q), design } } } };
      let ex = 0, ey = 0;
      for (let p = 0; p < 50; p++) {
        const chunk = new Float32Array(packet * 2);
        for (let i = 0; i < packet; i++) { const v = 0.05 * Math.sin((2 * Math.PI * f * (p * packet + i)) / sr); chunk[2 * i] = v; chunk[2 * i + 1] = v; }
        const out = proc.process(new Map([['song', chunk]]), snapshot);
        if (p >= 25) for (let i = 0; i < packet; i++) { ex += chunk[2 * i] ** 2; ey += out[2 * i] ** 2; }
      }
      return 10 * Math.log10(ey / ex);
    };
    const target = 20 * Math.log10(analog(band, f, sr));
    expect(Math.abs(measure('rbj') - target)).toBeGreaterThan(0.5);
    expect(Math.abs(measure('matched') - target)).toBeLessThan(0.1);
    // Betreiber 2026-12-15: ohne Feld gilt der matched-Standard.
    expect(Math.abs(measure() - target)).toBeLessThan(0.1);
  });

  it('Aliasing (aliasingMeasure): EQ-Kette ist linear, Rest bei 48/96 kHz < −120 dB', () => {
    for (const sr of [48000, 96000]) {
      const node = new ParametricEqNode('c4', EQ_BANDS.map((b, i) => ({ id: `b${i}`, type: b.type, freq: b.freq, q: b.q })));
      node.setMatchedDesign(true);
      EQ_BANDS.forEach((_b, i) => node.setBandGain(`b${i}`, i % 2 ? -12 : 12));
      const port = new AudioPort(node, 'output', 'c4-in');
      node.inputs[0].connections[0] = port;
      const total = ALIAS_TEST_N * 12, y = new Float64Array(total);
      for (let s = 0; s < total; s += 128) {
        port.buffer = [Float32Array.from({ length: 128 }, (_, i) => aliasTestSample(s + i, 0.25))];
        node.process({ sampleRate: sr, bufferSize: 128, currentTime: s / sr, quantum: 128 });
        y.set((node.outputs[0].buffer as Float32Array[])[0], s);
      }
      const db = aliasToSignalDb(y.subarray(total - ALIAS_TEST_N));
      console.info(`C4 Aliasing ${sr / 1000} kHz bei ${aliasTestFrequency(sr).toFixed(0)} Hz: ${db.toFixed(1)} dB`);
      expect(db).toBeLessThan(-120);
    }
  });
});
