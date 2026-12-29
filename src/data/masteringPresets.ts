import { EQ_BANDS, type EqBandType } from '../../shared/eqBands';

/**
 * TODO 2.4 B6 (Betreiber 2026-12-15): Mastering-Presets nutzen ausschließlich die 12
 * Frequenzen aus `shared/eqBands.ts`; Frequenz, Güte und Typ kommen von dort, das Preset
 * liefert nur den Gain je Band. Die Gains wurden per Least-Squares (log-Frequenzraster
 * 20 Hz–20 kHz, 241 Punkte, 96 kHz, matched-Entwurf) an die frühere Kurve mit eigenen
 * Frequenzen angenähert; Abweichung je Preset in `tests/masteringPresetsSsot.test.ts`.
 */
export interface ToneShiftBand { readonly freq: number; readonly q: number; readonly type: EqBandType; gain: number }
export interface ToneShift { tilt_gain: number; bands: ToneShiftBand[] }

function toneShift(tilt: number, gains: readonly number[]): ToneShift {
  return { tilt_gain: tilt, bands: EQ_BANDS.map((b, i) => ({ freq: b.freq, q: b.q, type: b.type, gain: gains[i] ?? 0 })) };
}

export const MASTERING_PRESETS = {
  /** Vorgabe ohne gespeicherten Stand: masterMONK zu öffnen darf den Klang des Main nicht ändern (Low Cut 10 Hz = aus). */
  'neutral': {
    name: 'Neutral',
    master_me: { input_gain: 0, highpass_freq: 10, tilt_gain: 0, target_loudness: -10, strength: 65, attack: 10, release: 50, limiter_threshold: -1 },
    tone_shift: toneShift(0, [])
  },
  'techno_club': {
    name: 'Techno Club',
    master_me: { input_gain: 0, highpass_freq: 25, tilt_gain: -1.5, target_loudness: -10, strength: 65, attack: 5, release: 80, limiter_threshold: -1 },
    tone_shift: toneShift(-1, [3, 1, -2, -1.5, 0, 1, -2, 1.5, 2, 1, 0, 0])
  },
  'goa': {
    name: 'Goa',
    master_me: { input_gain: 1, highpass_freq: 30, tilt_gain: 0, target_loudness: -11, strength: 50, attack: 8, release: 100, limiter_threshold: -1 },
    tone_shift: toneShift(0.5, [2.1, 1.5, -0.4, -0.7, -0.7, 1.1, 1.8, 1.5, 2.1, 1.6, -0.1, 0.2])
  },
  'psytrance': {
    name: 'Psytrance',
    master_me: { input_gain: 2, highpass_freq: 35, tilt_gain: 0.5, target_loudness: -9, strength: 70, attack: 3, release: 60, limiter_threshold: -0.5 },
    tone_shift: toneShift(1, [4, 2.1, 0, -1.7, -0.9, 1.3, 1.7, 2.9, 2.6, 1.8, 0.5, 0.4])
  },
  'bounce': {
    name: 'Bounce',
    master_me: { input_gain: 1, highpass_freq: 40, tilt_gain: -0.5, target_loudness: -10, strength: 60, attack: 6, release: 90, limiter_threshold: -1 },
    tone_shift: toneShift(0, [3.6, 1.9, 1.1, -1.1, -0.6, 1.2, 1.6, 0.1, 2.7, 0.3, -0.3, -0.4])
  },
  'hard_bounce': {
    name: 'Hard Bounce',
    master_me: { input_gain: 3, highpass_freq: 40, tilt_gain: -1, target_loudness: -8, strength: 80, attack: 2, release: 50, limiter_threshold: -0.2 },
    tone_shift: toneShift(0.5, [4.7, 2.5, 0.4, -2.2, -0.7, 1.4, 1.9, -0.1, 3.6, 0.6, -0.5, -0.5])
  },
  'peak_time_techno': {
    name: 'Peak Time Techno',
    master_me: { input_gain: 2, highpass_freq: 28, tilt_gain: -1, target_loudness: -9, strength: 75, attack: 4, release: 70, limiter_threshold: -0.5 },
    tone_shift: toneShift(0, [3.8, 1.7, -0.9, -1.2, -0.8, 1, -0.5, 1, 2.5, 1.3, -0.2, 0.1])
  },
  'hardcore': {
    name: 'Hardcore',
    master_me: { input_gain: 4, highpass_freq: 35, tilt_gain: 0.5, target_loudness: -7, strength: 90, attack: 1, release: 40, limiter_threshold: -0.1 },
    tone_shift: toneShift(1.5, [4.8, 1.8, 1.9, -2.3, -1.4, 1.9, 2.8, 0.3, 4.1, 0.8, 0.3, -0.2])
  },
  'house': {
    name: 'House',
    master_me: { input_gain: 0, highpass_freq: 30, tilt_gain: 0, target_loudness: -12, strength: 50, attack: 10, release: 120, limiter_threshold: -1.5 },
    tone_shift: toneShift(0, [2.3, 1.1, 0.1, -1, -0.7, 0.5, 0.7, 0.5, 2.2, -0.2, -0.2, -0.4])
  },
  'trance': {
    name: 'Trance',
    master_me: { input_gain: 1, highpass_freq: 35, tilt_gain: 0.5, target_loudness: -11, strength: 55, attack: 8, release: 110, limiter_threshold: -1 },
    tone_shift: toneShift(0.5, [2.8, 1.5, 0, -1.3, -1, 1.2, 1.1, -0.2, 3, 0.1, -0.4, -0.5])
  },
  'cinematic_techno': {
    name: 'Cinematic Techno',
    master_me: { input_gain: 0, highpass_freq: 20, tilt_gain: -0.5, target_loudness: -14, strength: 40, attack: 15, release: 180, limiter_threshold: -2 },
    tone_shift: toneShift(-0.5, [2.7, 0.8, -1.5, -2.1, 0.1, -1, 0.6, 1.3, 1.6, 1.5, -0.3, 0.2])
  }
};
