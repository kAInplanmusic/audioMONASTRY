/**
 * Mastering-Presets (Betreiber 2026-12-15/2026-12-29) nutzen ausschließlich die 15 masterMONK-Bänder
 * aus `shared/eqBands.ts`. Prüft (1) Anzahl und Grenzen der Gains, (2) die Kurvenabweichung je Preset
 * gegenüber der ursprünglichen Kurve mit eigenen Frequenzen (Referenz unten) auf einem log-Raster
 * 30 Hz–16 kHz (241 Punkte, 96 kHz, matched-Entwurf wie der Standard).
 */
import { describe, expect, it } from 'vitest';
import { MASTER_EQ_BANDS, type EqBandType } from '../shared/eqBands';
import { chainMagnitude, type EqBandParams } from '../shared/eqMath';
import { presetEq } from '../src/core/dsp/masterSuiteSettings';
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
/** Dokumentierte Grenzen für den 15-Band-Satz (2026-12-29 neu gemessen, aufgerundet auf 0,01 dB). */
const BOUNDS: Record<string, { maxDb: number; rmsDb: number }> = {
  techno_club: { maxDb: 0.66, rmsDb: 0.23 },
  goa: { maxDb: 0.89, rmsDb: 0.33 },
  psytrance: { maxDb: 1.05, rmsDb: 0.48 },
  bounce: { maxDb: 1.02, rmsDb: 0.46 },
  hard_bounce: { maxDb: 1.32, rmsDb: 0.59 },
  peak_time_techno: { maxDb: 1.16, rmsDb: 0.40 },
  hardcore: { maxDb: 1.85, rmsDb: 0.81 },
  house: { maxDb: 0.78, rmsDb: 0.33 },
  trance: { maxDb: 1.16, rmsDb: 0.46 },
  cinematic_techno: { maxDb: 0.87, rmsDb: 0.31 },
};

const SR = 96000;
const GRID = Array.from({ length: 241 }, (_, i) => 30 * Math.pow(16000 / 30, i / 240));
const db = (bands: EqBandParams[], f: number) => 20 * Math.log10(chainMagnitude(bands, f, SR));

describe('Mastering-Presets auf den 15 masterMONK-Bändern', () => {
  for (const [key, preset] of Object.entries(MASTERING_PRESETS)) {
    it(`${key}: 15 Gains in Grenzen`, () => {
      expect(preset.eq).toHaveLength(MASTER_EQ_BANDS.length);
      expect(preset.eq.every((g) => Number.isFinite(g) && Math.abs(g) <= 12)).toBe(true);
    });
    // „Neutral“ hatte nie eine frühere Kurve: alle Bänder 0 dB.
    if (key === 'neutral') {
      it('neutral: alle Bänder 0 dB, EQ bleibt aus', () => { expect(presetEq(preset.eq)).toEqual({ on: false, gains: Array(15).fill(0) }); });
      continue;
    }
    it(`${key}: Kurvenabweichung zur früheren Kurve innerhalb der dokumentierten Grenze`, () => {
      const legacy: EqBandParams[] = LEGACY[key].map(([freq, gainDb, q, type]) => ({ type: type ?? 'peaking', freq, q, gainDb, matched: true }));
      const mapped: EqBandParams[] = MASTER_EQ_BANDS.map((b, i) => ({ type: b.type, freq: b.freq, q: b.q, gainDb: preset.eq[i], matched: true }));
      let max = 0, sq = 0;
      for (const f of GRID) { const e = db(mapped, f) - db(legacy, f); max = Math.max(max, Math.abs(e)); sq += e * e; }
      expect(max).toBeLessThanOrEqual(BOUNDS[key].maxDb);
      expect(Math.sqrt(sq / GRID.length)).toBeLessThanOrEqual(BOUNDS[key].rmsDb);
      expect(presetEq(preset.eq).on).toBe(true);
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
