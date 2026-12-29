/**
 * syntisamplerMONK · bandbegrenzte Wellentabellen (selbst berechnet)
 * =================================================================
 * Jede Welle wird aus Obertönen aufgebaut und in 18 Stufen mit abnehmender
 * Obertonzahl abgelegt (halbe Oktave Abstand). Der Oszillator wählt die Stufe,
 * deren höchster Oberton unter der halben Abtastrate bleibt – dadurch faltet
 * nichts zurück.
 *
 * Gerechnet wird einmal im Haupt-Thread (≈ 40 ms); der Worklet bekommt den
 * fertigen Speicher übertragen und rechnet nie Tabellen.
 */
export const TABLE_SIZE = 2048;
const STRIDE = TABLE_SIZE + 1;
/** Obertöne je Stufe. */
export const TABLE_HARMONICS: readonly number[] = [512, 362, 256, 181, 128, 90, 64, 45, 32, 22, 16, 11, 8, 5, 4, 3, 2, 1];
const LEVELS = TABLE_HARMONICS.length;

/** Wellen der Tabellen-Quelle: je 5 Bilder, dazwischen wird übergeblendet. */
export const WAVE_FRAMES = 5;
export const WAVE_NAMES = ['Klassik', 'Vokal', 'Glocke', 'Digital', 'Orgel', 'Sync'] as const;
/** Einzelwellen vor den Tabellen: Dreieck, Säge (Sinus und Puls entstehen daraus bzw. aus der Sinustabelle). */
export const SHAPE_TRIANGLE = 0;
export const SHAPE_SAW = 1;
const SHAPES = 2;

type Spectrum = (h: number) => number;
const saw: Spectrum = (h) => 1 / h;
const square: Spectrum = (h) => (h & 1 ? 1 / h : 0);
const triangle: Spectrum = (h) => (h & 1 ? ((h >> 1) & 1 ? -1 : 1) / (h * h) : 0);
const sine: Spectrum = (h) => (h === 1 ? 1 : 0);
const list = (amps: number[]): Spectrum => (h) => amps[h - 1] ?? 0;
/** Formanten auf fester Obertonlage (Grundton um 120 Hz gedacht). */
const vowel = (formants: [number, number, number][]): Spectrum => (h) => {
  let a = 0.04 / h;
  for (const [hz, width, gain] of formants) a += gain * Math.exp(-(((h * 120 - hz) / width) ** 2)) / Math.sqrt(h);
  return a;
};
const partials = (pairs: Record<number, number>): Spectrum => (h) => pairs[h] ?? 0;
const comb = (duty: number, tilt: number): Spectrum => (h) => Math.abs(Math.sin(Math.PI * h * duty)) / h ** tilt;
/** Buckel um den k-ten Oberton, wie bei einem mitgezogenen Oszillator. */
const bump = (center: number): Spectrum => (h) => 0.35 / h + 1 / (1 + ((h - center) / 1.6) ** 2) * (h > center * 3 ? 0.4 : 1) / Math.sqrt(h);

const WAVES: readonly (readonly Spectrum[])[] = [
  [sine, triangle, square, (h) => (h & 1 ? 1 : 0.5) / h, saw],
  [
    vowel([[300, 90, 1], [870, 120, 0.4], [2240, 200, 0.2]]), vowel([[450, 110, 1], [800, 130, 0.7], [2830, 220, 0.15]]),
    vowel([[800, 150, 1], [1150, 160, 0.8], [2900, 250, 0.25]]), vowel([[500, 110, 1], [1750, 200, 0.6], [2600, 250, 0.4]]),
    vowel([[280, 80, 1], [2250, 220, 0.6], [3000, 260, 0.5]]),
  ],
  [
    partials({ 1: 1, 4: 0.3 }), partials({ 1: 1, 3: 0.4, 7: 0.3 }), partials({ 1: 0.8, 5: 0.5, 9: 0.35, 13: 0.2 }),
    partials({ 1: 0.7, 6: 0.5, 11: 0.45, 17: 0.3, 23: 0.15 }), partials({ 1: 0.6, 7: 0.5, 13: 0.45, 19: 0.4, 29: 0.25, 37: 0.15 }),
  ],
  [comb(0.5, 1.2), comb(0.27, 1.05), comb(0.13, 0.95), comb(0.07, 0.9), comb(0.03, 0.85)],
  [
    list([1, 0.5]), list([1, 0.8, 0.6, 0.4]), list([0.8, 1, 0.5, 0.7, 0, 0.4, 0, 0.5]),
    list([1, 0.9, 0.8, 0.8, 0, 0.6, 0, 0.7, 0, 0.3, 0, 0.4]), list([0.6, 0.8, 1, 0.9, 0.3, 0.8, 0, 0.9, 0.3, 0.5, 0, 0.7, 0, 0, 0, 0.6]),
  ],
  [bump(1), bump(3), bump(6), bump(11), bump(18)],
];

/** Zahl der Bilder im Speicher. */
const FRAME_COUNT = SHAPES + WAVES.length * WAVE_FRAMES;
export const TABLES_LENGTH = FRAME_COUNT * LEVELS * STRIDE;

/** Startindex eines Bildes der Welle `wave` in Stufe `level`. */
export const waveOffset = (wave: number, frame: number, level: number): number =>
  ((SHAPES + wave * WAVE_FRAMES + frame) * LEVELS + level) * STRIDE;
export const shapeOffset = (shape: number, level: number): number => (shape * LEVELS + level) * STRIDE;

/** Kleinste Stufe, deren Obertöne bei `inc` Umläufen je Sample unter der halben Abtastrate liegen. */
export function tableLevel(inc: number): number {
  const max = 0.5 / Math.max(1e-9, inc);
  let level = 0;
  while (level < LEVELS - 1 && TABLE_HARMONICS[level] > max) level++;
  return level;
}

/** In-place-FFT (Zweierpotenz), nur für den Tabellenaufbau. */
function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const r = re[i]; re[i] = re[j]; re[j] = r; const m = im[i]; im[i] = im[j]; im[j] = m; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1, ang = (2 * Math.PI) / len;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const j = i + half;
        const xr = re[j] * wr - im[j] * wi, xi = re[j] * wi + im[j] * wr;
        re[j] = re[i] - xr; im[j] = im[i] - xi;
        re[i] += xr; im[i] += xi;
      }
    }
  }
}

/**
 * Alle Tabellen (≈ 4,7 MB). Normiert auf gleichen Effektivwert (0,5), damit das
 * Überblenden die Lautheit nicht ändert; Spitze höchstens 1,5.
 */
export function createSyntiTables(): Float32Array {
  const out = new Float32Array(TABLES_LENGTH);
  const spectra: Spectrum[] = [triangle, saw, ...WAVES.flat()];
  const re = new Float64Array(TABLE_SIZE), im = new Float64Array(TABLE_SIZE);
  spectra.forEach((spectrum, frame) => {
    let gain = 1;
    TABLE_HARMONICS.forEach((count, level) => {
      re.fill(0); im.fill(0);
      // Sinusreihe: Σ a·sin(hx) = Im(Σ a·e^{ihx}).
      for (let h = 1; h <= count; h++) re[h] = spectrum(h);
      fft(re, im);
      if (level === 0) {
        let sum = 0, peak = 0;
        for (let i = 0; i < TABLE_SIZE; i++) { sum += im[i] * im[i]; peak = Math.max(peak, Math.abs(im[i])); }
        gain = Math.min(0.5 / Math.sqrt(sum / TABLE_SIZE), 1.5 / peak);
      }
      const at = (frame * LEVELS + level) * STRIDE;
      for (let i = 0; i < TABLE_SIZE; i++) out[at + i] = im[i] * gain;
      out[at + TABLE_SIZE] = out[at];
    });
  });
  return out;
}
