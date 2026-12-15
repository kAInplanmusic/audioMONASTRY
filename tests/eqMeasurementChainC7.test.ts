/**
 * TODO 2.4 C7: Messkette als Test. Volle 12-Band-Kette (eqMONK → Backend-Main-EQ)
 * mit typischen und extremen Einstellungen, eingespeist als PCM24-Beitrag über
 * `BackendMainMixer` (wie der Transport), mit aktivem masterMONK-Limiter:
 *  - Pegelpfad stimmt je Messton mit der analytischen Kette (`shared/eqMath.ts`)
 *    inkl. empfohlenem Vorpegel überein (≤ 0,1 dB, docs/DSP_PARITY_TOLERANCES.md),
 *  - der Limiter greift nicht ein (Gain-Reduktion 0 dB),
 *  - keine Clipping-Warnung (`clippedSamples`/`waveform.clipped` = 0), Ausgang endlich.
 * CPU-Aussetzer prüfen weiterhin `audio:gate`/`audit:rt` (unverändert, hier nicht wiederholt).
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS, sanitizeEqPreampDb, type EqBandType } from '../shared/eqBands';
import { chainMagnitude, recommendPreamp, type EqBandParams } from '../shared/eqMath';
import { BackendMainMixer } from '../server/backendMainMixer';
import type { MainProcessorSnapshot } from '../server/backendMainProcessors';

const TONES = [40, 80, 150, 300, 500, 1000, 2500, 4000, 8000, 12000, 16000, 20000];
const TONE_AMP = 0.25 / TONES.length; // Summenspitze ≤ −12 dBFS vor dem EQ
const SECONDS = 4;
const TOL_DB = 0.1;

interface Setting { name: string; gains: number[]; qs: number[]; types: EqBandType[]; slopes: number[] }
const defaults = (): Setting => ({ name: '', gains: Array(12).fill(0), qs: EQ_BANDS.map((b) => b.q), types: EQ_BANDS.map((b) => b.type), slopes: Array(12).fill(12) });
const SETTINGS: Setting[] = [
  { ...defaults(), name: 'typisch (Preset)', gains: [4, 2, -3, 0, 1.5, -2, 3, 0, -4, 2.5, 5, -1] },
  { ...defaults(), name: 'extrem: ±23 dB abwechselnd, Q 18 (Vorpegel-Grenze −24 dB inkl. 0,5 dB Reserve)', gains: EQ_BANDS.map((_b, i) => (i % 2 ? -23 : 23)), qs: Array(12).fill(18), types: EQ_BANDS.map(() => 'peaking') },
  (() => {
    const s = { ...defaults(), name: 'extrem: Cuts 48 dB/Okt. + Shelves ±12 dB + Glocke Q 18' };
    s.types[0] = 'highpass'; s.slopes[0] = 48; s.qs[0] = 0.707;
    s.types[11] = 'lowpass'; s.slopes[11] = 48; s.qs[11] = 0.707;
    s.types[1] = 'lowshelf'; s.gains[1] = 12; s.qs[1] = 1;
    s.types[9] = 'highshelf'; s.gains[9] = -12; s.qs[9] = 1;
    s.gains[5] = 18; s.qs[5] = 18;
    return s;
  })(),
];

function bandsOf(s: Setting): EqBandParams[] {
  return EQ_BANDS.map((b, i) => ({ type: s.types[i], freq: b.freq, q: s.qs[i], gainDb: s.gains[i], slope: s.slopes[i], matched: true }));
}

function toneAmplitude(y: Float64Array, freq: number, sr: number, from: number, len: number): number {
  let re = 0, im = 0;
  for (let i = 0; i < len; i++) { const ph = (2 * Math.PI * freq * (from + i)) / sr; re += y[from + i] * Math.cos(ph); im -= y[from + i] * Math.sin(ph); }
  return (2 * Math.hypot(re, im)) / len;
}

describe('C7: volle 12-Band-Messkette ohne Limiter-Eingriff und ohne Clipping', () => {
  for (const sr of [48000, 96000] as const) {
    for (const setting of SETTINGS) {
      it(`${sr / 1000} kHz – ${setting.name}`, () => {
        const bands = bandsOf(setting);
        const tones = TONES.filter((f) => f < sr / 2 * 0.95);
        const { preampDb: rec } = recommendPreamp(bands, sr, 0.5);
        const preampDb = sanitizeEqPreampDb(rec);
        expect(preampDb).toBe(rec); // Empfehlung liegt im zulässigen Bereich
        const snapshot: MainProcessorSnapshot = {
          eq: { active: true, epoch: 1, parameters: { main: { bands: setting.gains, qs: setting.qs, types: setting.types, slopes: setting.slopes, preampDb, power: true } } },
          master: { active: true, epoch: 1, parameters: { limiter: { active: true, ceilingDb: -1, truePeak: true } } },
        };
        const mixer = new BackendMainMixer(sr, () => snapshot);
        const packet = sr / 100;
        const total = sr * SECONDS;
        const y = new Float64Array(total);
        let clipped = 0, waveClipped = 0, maxGr = 0;
        for (let start = 0, seq = 0; start < total; start += packet, seq++) {
          const pcm = new Uint8Array(packet * 6);
          for (let i = 0; i < packet; i++) {
            let v = 0;
            for (const f of tones) v += TONE_AMP * Math.sin((2 * Math.PI * f * (start + i)) / sr);
            const s = Math.round(v * 8388608);
            for (let ch = 0; ch < 2; ch++) { const o = i * 6 + ch * 3; pcm[o] = s & 255; pcm[o + 1] = (s >> 8) & 255; pcm[o + 2] = (s >> 16) & 255; }
          }
          mixer.enqueue('song', seq, start, pcm);
          const out = mixer.mix(packet);
          clipped += out.clippedSamples; waveClipped += out.waveform.clipped;
          maxGr = Math.max(maxGr, Math.abs(mixer.processors.lastReport.limiter?.gainReductionDb ?? 0));
          for (let i = 0; i < packet; i++) {
            const v = out.pcm.readIntLE(i * 6, 3) / 8388608;
            expect(Number.isFinite(v)).toBe(true);
            y[start + i] = v;
          }
        }
        expect(mixer.processors.lastReport.limiter?.active).toBe(true);
        expect(maxGr).toBe(0);
        expect(clipped).toBe(0);
        expect(waveClipped).toBe(0);
        // Pegelpfad: letzte Sekunde (ganzzahlige Periodenzahl je Ton), Limiter-Vorlauf egal (Betrag).
        for (const f of tones) {
          const measured = 20 * Math.log10(toneAmplitude(y, f, sr, total - sr, sr) / TONE_AMP);
          const expected = preampDb + 20 * Math.log10(chainMagnitude(bands, f, sr));
          if (expected < -60) continue; // tief gesperrte Töne: unter PCM24-/Nachbarton-Grenze nicht sinnvoll messbar
          expect(Math.abs(measured - expected), `${f} Hz`).toBeLessThanOrEqual(TOL_DB);
        }
      });
    }
  }
});
