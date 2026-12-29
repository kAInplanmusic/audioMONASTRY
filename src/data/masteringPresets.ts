import { MASTER_EQ_BANDS } from '../../shared/eqBands';

/**
 * Mastering-Presets (Betreiber 2026-12-15/2026-12-29): `eq` = Gains (dB) der 15 masterMONK-Bänder
 * aus `shared/eqBands.ts`; Frequenz, Güte und Typ kommen von dort. Die Gains nähern per
 * Least-Squares (30 Hz–16 kHz) die früheren Klangkurven an; Abweichung je Preset in
 * `tests/masteringPresetsSsot.test.ts`.
 */
const eq = (...gains: number[]): readonly number[] => MASTER_EQ_BANDS.map((_b, i) => gains[i] ?? 0);

export const MASTERING_PRESETS = {
  /** Vorgabe ohne gespeicherten Stand: masterMONK zu öffnen darf den Klang des Main nicht ändern (Low Cut 10 Hz = aus). */
  'neutral': {
    name: 'Neutral',
    master_me: { input_gain: 0, highpass_freq: 10, tilt_gain: 0, target_loudness: -10, strength: 65, attack: 10, release: 50, limiter_threshold: -1 },
    eq: eq()
  },
  'techno_club': {
    name: 'Techno Club',
    master_me: { input_gain: 0, highpass_freq: 25, tilt_gain: -1.5, target_loudness: -10, strength: 65, attack: 5, release: 80, limiter_threshold: -1 },
    eq: eq(3.1, 1, 0.3, 0.2, -1.7, -0.9, -0.7, 0.3, 0.9, 0, -1.6, 1.3, 0.6, 1.3, 2.8)
  },
  'goa': {
    name: 'Goa',
    master_me: { input_gain: 1, highpass_freq: 30, tilt_gain: 0, target_loudness: -11, strength: 50, attack: 8, release: 100, limiter_threshold: -1 },
    eq: eq(2.2, 0.7, 0.6, 0.7, -0.4, -0.5, -0.8, -0.3, 0.9, 0.3, 1.9, 1.5, 0.5, 1.5, 3.5)
  },
  'psytrance': {
    name: 'Psytrance',
    master_me: { input_gain: 2, highpass_freq: 35, tilt_gain: 0.5, target_loudness: -9, strength: 70, attack: 3, release: 60, limiter_threshold: -0.5 },
    eq: eq(4.1, 1.3, 0.8, 1, -0.1, -1.3, -1.4, -0.3, 1.1, 0.3, 2, 2.8, 0.9, 2, 4.9)
  },
  'bounce': {
    name: 'Bounce',
    master_me: { input_gain: 1, highpass_freq: 40, tilt_gain: -0.5, target_loudness: -10, strength: 60, attack: 6, release: 90, limiter_threshold: -1 },
    eq: eq(3.7, 1.2, 0.7, 1, 0.8, -0.9, -0.9, -0.2, 1, 0.3, 1.5, 0.1, 0.4, 1.4, 2.2)
  },
  'hard_bounce': {
    name: 'Hard Bounce',
    master_me: { input_gain: 3, highpass_freq: 40, tilt_gain: -1, target_loudness: -8, strength: 80, attack: 2, release: 50, limiter_threshold: -0.2 },
    eq: eq(4.9, 1.5, 1, 1.2, 0.2, -1.6, -1.5, -0.1, 1.2, 0.3, 1.7, 0, 0.4, 1.9, 3)
  },
  'peak_time_techno': {
    name: 'Peak Time Techno',
    master_me: { input_gain: 2, highpass_freq: 28, tilt_gain: -1, target_loudness: -9, strength: 75, attack: 4, release: 70, limiter_threshold: -0.5 },
    eq: eq(3.9, 1.2, 0.6, 0.7, -0.9, -0.9, -1.1, -0.3, 0.8, 0.1, -0.3, 0.9, 0.5, 1.6, 3.4)
  },
  'hardcore': {
    name: 'Hardcore',
    master_me: { input_gain: 4, highpass_freq: 35, tilt_gain: 0.5, target_loudness: -7, strength: 90, attack: 1, release: 40, limiter_threshold: -0.1 },
    eq: eq(5, 1.6, 0.5, 0.9, 1.5, -1.9, -2, -0.5, 1.5, 0.4, 2.6, 0.4, 0.6, 2.5, 4.7)
  },
  'house': {
    name: 'House',
    master_me: { input_gain: 0, highpass_freq: 30, tilt_gain: 0, target_loudness: -12, strength: 50, attack: 10, release: 120, limiter_threshold: -1.5 },
    eq: eq(2.4, 0.8, 0.4, 0.5, 0, -0.8, -0.9, -0.4, 0.4, 0.1, 0.7, 0.5, 0.4, 1.1, 1.4)
  },
  'trance': {
    name: 'Trance',
    master_me: { input_gain: 1, highpass_freq: 35, tilt_gain: 0.5, target_loudness: -11, strength: 55, attack: 8, release: 110, limiter_threshold: -1 },
    eq: eq(2.9, 0.9, 0.6, 0.7, -0.1, -1, -1.3, -0.4, 1, 0.2, 0.9, -0.2, 0.3, 1.5, 2.1)
  },
  'cinematic_techno': {
    name: 'Cinematic Techno',
    master_me: { input_gain: 0, highpass_freq: 20, tilt_gain: -0.5, target_loudness: -14, strength: 40, attack: 15, release: 180, limiter_threshold: -2 },
    eq: eq(2.8, 0.9, 0.2, 0.2, -1.2, -1.3, -0.9, 0, -0.9, -0.1, 0.8, 1.2, 0.4, 1.1, 2.7)
  }
};
