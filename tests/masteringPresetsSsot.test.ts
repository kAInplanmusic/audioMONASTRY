/**
 * TODO 2.4 B6 (Betreiber 2026-12-15): EQ-/Mastering-Presets nutzen ausschließlich die
 * 12 Frequenzen aus `shared/eqBands.ts`. Prüft (1) kein Preset hat eigene Frequenz/Güte/
 * Typ, (2) die Kurvenabweichung je Preset gegenüber der früheren Kurve mit eigenen
 * Frequenzen (Referenz unten, Stand vor B6) auf einem log-Raster 20 Hz–20 kHz (241 Punkte,
 * 96 kHz, matched-Entwurf wie der Standard). Dokumentierte Abweichung (max/RMS in dB):
 *   techno_club: max 0.00 dB, RMS 0.00 dB (vorher Gains 1:1 auf SSOT: max 0.00 / RMS 0.00)
 *   goa: max 0.95 dB, RMS 0.30 dB (vorher Gains 1:1 auf SSOT: max 1.05 / RMS 0.44)
 *   psytrance: max 1.30 dB, RMS 0.52 dB (vorher Gains 1:1 auf SSOT: max 2.52 / RMS 1.03)
 *   bounce: max 1.25 dB, RMS 0.48 dB (vorher Gains 1:1 auf SSOT: max 2.36 / RMS 1.10)
 *   hard_bounce: max 1.53 dB, RMS 0.64 dB (vorher Gains 1:1 auf SSOT: max 3.33 / RMS 1.42)
 *   peak_time_techno: max 1.39 dB, RMS 0.42 dB (vorher Gains 1:1 auf SSOT: max 1.55 / RMS 0.57)
 *   hardcore: max 1.72 dB, RMS 0.73 dB (vorher Gains 1:1 auf SSOT: max 5.43 / RMS 2.01)
 *   house: max 0.77 dB, RMS 0.35 dB (vorher Gains 1:1 auf SSOT: max 1.64 / RMS 0.66)
 *   trance: max 1.02 dB, RMS 0.45 dB (vorher Gains 1:1 auf SSOT: max 2.31 / RMS 0.98)
 *   cinematic_techno: max 0.61 dB, RMS 0.20 dB (vorher Gains 1:1 auf SSOT: max 0.69 / RMS 0.31)
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS, type EqBandType } from '../shared/eqBands';
import { chainMagnitude, type EqBandParams } from '../shared/eqMath';
import { MASTERING_PRESETS } from '../src/data/masteringPresets';

/** Frühere Preset-Bänder [freq, gain, q, type?] (Stand vor B6), nur als Messreferenz. */
const LEGACY: Record<string, Array<[number, number, number, EqBandType?]>> = {
  techno_club: [[40, 3, 1.5, 'lowshelf'], [80, 1, 2.0], [150, -2, 2.5], [300, -1.5, 2.0], [500, 0, 1.0], [1000, 1, 1.5], [2500, -2, 2.0], [4000, 1.5, 1.5], [8000, 2, 1.0, 'highshelf'], [12000, 1, 1.0, 'highshelf'], [16000, 0, 1.0], [20000, 0, 1.0]],
  goa: [[45, 2, 1.5, 'lowshelf'], [90, 1.5, 2.0], [200, -1, 2.5], [400, -1, 2.0], [800, 0, 1.0], [1500, 1.5, 1.5], [3000, 2, 2.0], [5000, 1, 1.5], [9000, 2.5, 1.0, 'highshelf'], [14000, 1.5, 1.0, 'highshelf'], [16000, 0, 1.0], [20000, 0, 1.0]],
  psytrance: [[50, 3.5, 1.5, 'lowshelf'], [100, 2, 2.0], [250, -2.5, 2.5], [500, -1.5, 2.0], [1000, 0.5, 1.0], [2000, 2, 1.5], [4000, 2.5, 2.0], [6000, 1.5, 1.5], [10000, 3, 1.0, 'highshelf'], [15000, 2, 1.0, 'highshelf'], [18000, 1, 1.0], [20000, 0, 1.0]],
  bounce: [[60, 3, 1.5, 'lowshelf'], [120, 2, 2.0], [300, -1.5, 2.5], [600, -1, 2.0], [1200, 1, 1.0], [2500, 1.5, 1.5], [5000, -1, 2.0], [8000, 2, 1.5], [12000, 1.5, 1.0, 'highshelf'], [16000, 1, 1.0, 'highshelf'], [18000, 0, 1.0], [20000, 0, 1.0]],
  hard_bounce: [[55, 4, 1.5, 'lowshelf'], [110, 2.5, 2.0], [250, -3, 2.5], [500, -1.5, 2.0], [1000, 1, 1.0], [2500, 2, 1.5], [4500, -1.5, 2.0], [8000, 2.5, 1.5], [12000, 2, 1.0, 'highshelf'], [16000, 1.5, 1.0, 'highshelf'], [18000, 0, 1.0], [20000, 0, 1.0]],
  peak_time_techno: [[45, 3.5, 1.5, 'lowshelf'], [90, 1.5, 2.0], [200, -2, 2.5], [400, -1.5, 2.0], [800, 0, 1.0], [1500, 1, 1.5], [3000, -1, 2.0], [5000, 1.5, 1.5], [9000, 2.5, 1.0, 'highshelf'], [14000, 1.5, 1.0, 'highshelf'], [16000, 0, 1.0], [20000, 0, 1.0]],
  hardcore: [[60, 4, 1.5, 'lowshelf'], [150, 2.5, 2.0], [300, -3.5, 2.5], [600, -2, 2.0], [1200, 1.5, 1.0], [2500, 3, 1.5], [4000, -2, 2.0], [7000, 3, 1.5], [11000, 2.5, 1.0, 'highshelf'], [15000, 2, 1.0, 'highshelf'], [18000, 1, 1.0], [20000, 0, 1.0]],
  house: [[55, 2, 1.5, 'lowshelf'], [110, 1, 2.0], [250, -1.5, 2.5], [500, -1, 2.0], [1000, 0, 1.0], [2000, 1, 1.5], [4000, 0, 2.0], [8000, 1.5, 1.5], [12000, 1, 1.0, 'highshelf'], [16000, 0.5, 1.0, 'highshelf'], [18000, 0, 1.0], [20000, 0, 1.0]],
  trance: [[50, 2.5, 1.5, 'lowshelf'], [100, 1.5, 2.0], [250, -2, 2.5], [500, -1.5, 2.0], [1000, 0.5, 1.0], [2000, 1.5, 1.5], [4000, -1, 2.0], [8000, 2, 1.5], [12000, 1.5, 1.0, 'highshelf'], [16000, 1, 1.0, 'highshelf'], [18000, 0, 1.0], [20000, 0, 1.0]],
  cinematic_techno: [[35, 3, 1.5, 'lowshelf'], [70, 1, 2.0], [150, -1.5, 2.5], [300, -2, 2.0], [600, 0, 1.0], [1200, -1, 1.5], [2500, 1, 2.0], [5000, 1.5, 1.5], [10000, 2, 1.0, 'highshelf'], [15000, 1.5, 1.0, 'highshelf'], [18000, 0, 1.0], [20000, 0, 1.0]],
};
/** Dokumentierte Grenzen (aufgerundet auf 0,01 dB). */
const BOUNDS: Record<string, { maxDb: number; rmsDb: number }> = {
  techno_club: { maxDb: 0.0, rmsDb: 0.0 },
  goa: { maxDb: 0.95, rmsDb: 0.31 },
  psytrance: { maxDb: 1.3, rmsDb: 0.52 },
  bounce: { maxDb: 1.25, rmsDb: 0.48 },
  hard_bounce: { maxDb: 1.54, rmsDb: 0.65 },
  peak_time_techno: { maxDb: 1.4, rmsDb: 0.42 },
  hardcore: { maxDb: 1.72, rmsDb: 0.74 },
  house: { maxDb: 0.77, rmsDb: 0.35 },
  trance: { maxDb: 1.02, rmsDb: 0.45 },
  cinematic_techno: { maxDb: 0.61, rmsDb: 0.21 },
};

const SR = 96000;
const GRID = Array.from({ length: 241 }, (_, i) => 20 * Math.pow(1000, i / 240));
const db = (bands: EqBandParams[], f: number) => 20 * Math.log10(chainMagnitude(bands, f, SR));

describe('B6: Mastering-Presets nur auf den 12 SSOT-Frequenzen', () => {
  const ssotFreqs = new Set(EQ_BANDS.map((b) => b.freq));
  for (const [key, preset] of Object.entries(MASTERING_PRESETS)) {
    it(`${key}: 12 Bänder, Frequenz/Güte/Typ aus der SSOT`, () => {
      expect(preset.tone_shift.bands).toHaveLength(EQ_BANDS.length);
      preset.tone_shift.bands.forEach((b, i) => {
        expect(ssotFreqs.has(b.freq)).toBe(true);
        expect(b.freq).toBe(EQ_BANDS[i].freq);
        expect(b.q).toBe(EQ_BANDS[i].q);
        expect(b.type).toBe(EQ_BANDS[i].type);
        expect(Number.isFinite(b.gain) && Math.abs(b.gain) <= 12).toBe(true);
      });
    });
    // „Neutral“ hatte nie eine frühere Kurve: alle Bänder 0 dB.
    if (key === 'neutral') {
      it('neutral: alle Bänder 0 dB', () => { expect(preset.tone_shift.bands.every((b) => b.gain === 0)).toBe(true); });
      continue;
    }
    it(`${key}: Kurvenabweichung zur früheren Kurve innerhalb der dokumentierten Grenze`, () => {
      const legacy: EqBandParams[] = LEGACY[key].map(([freq, gainDb, q, type]) => ({ type: type ?? 'peaking', freq, q, gainDb, matched: true }));
      const mapped: EqBandParams[] = preset.tone_shift.bands.map((b) => ({ type: b.type, freq: b.freq, q: b.q, gainDb: b.gain, matched: true }));
      const naive: EqBandParams[] = EQ_BANDS.map((b, i) => ({ type: b.type, freq: b.freq, q: b.q, gainDb: LEGACY[key][i][1], matched: true }));
      let max = 0, sq = 0, naiveSq = 0;
      for (const f of GRID) {
        const e = db(mapped, f) - db(legacy, f);
        const n = db(naive, f) - db(legacy, f);
        max = Math.max(max, Math.abs(e)); sq += e * e; naiveSq += n * n;
      }
      const rms = Math.sqrt(sq / GRID.length);
      expect(max).toBeLessThanOrEqual(BOUNDS[key].maxDb);
      expect(rms).toBeLessThanOrEqual(BOUNDS[key].rmsDb);
      // Annäherung nie schlechter als die bisherige 1:1-Übernahme der Gains
      expect(sq).toBeLessThanOrEqual(naiveSq + 1e-9);
    });
  }
});

describe('B6: keine Presetliste mit eigenen Frequenzen im Quelltext', () => {
  it('masteringPresets.ts enthält keine freq-Felder', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/data/masteringPresets.ts', import.meta.url), 'utf8');
    expect(/\bfreq\s*:\s*\d/.test(src)).toBe(false);
  });
});
