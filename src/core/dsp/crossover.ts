/**
 * Aktive Frequenzweichen (dspMONK-Ausgang, Betreiber 2026-12-29)
 * ==============================================================
 * Butterworth und Linkwitz-Riley als Biquad-Kaskade (latenzfrei) oder mit demselben Betragsgang
 * linearphasig als FIR. Linkwitz-Riley 2n = Butterworth n zweimal: Tief- und Hochpass summieren
 * sich zu glattem Betrag (12 dB/Okt. mit umgepolter Hochton-Seite).
 */
import { Radix2Fft } from '../audio/partitionedConvolver';

export const CROSSOVER_TYPES = ['off', 'bw6', 'bw12', 'bw18', 'bw24', 'bw48', 'lr12', 'lr24', 'lr48'] as const;
export type CrossoverType = typeof CROSSOVER_TYPES[number];
export type CrossoverSide = 'lowpass' | 'highpass';
export const isCrossoverType = (v: unknown): v is CrossoverType => (CROSSOVER_TYPES as readonly unknown[]).includes(v);

/** Biquads [b0, b1, b2, a1, a2] eines Butterworth-Filters der Ordnung `order` (bilinear, vorverzerrt). */
function butterworth(side: CrossoverSide, order: number, freq: number, sampleRate: number): Float64Array[] {
  const k = Math.tan((Math.PI * Math.min(freq, sampleRate * 0.45)) / sampleRate), high = side === 'highpass', out: Float64Array[] = [];
  if (order % 2) {
    const n = 1 / (1 + k), b = high ? n : k * n;
    out.push(Float64Array.of(b, high ? -b : b, 0, (k - 1) * n, 0));
  }
  for (let i = 0; i < Math.floor(order / 2); i++) {
    const q = 1 / (2 * Math.sin((Math.PI * (2 * i + 1)) / (2 * order)));
    const n = 1 / (1 + k / q + k * k), b = high ? n : k * k * n;
    out.push(Float64Array.of(b, high ? -2 * b : 2 * b, b, 2 * (k * k - 1) * n, (1 - k / q + k * k) * n));
  }
  return out;
}

export function crossoverSections(side: CrossoverSide, type: CrossoverType, freq: number, sampleRate: number): Float64Array[] {
  if (type === 'off') return [];
  const order = Number(type.slice(2)) / 6;
  if (type.startsWith('bw')) return butterworth(side, order, freq, sampleRate);
  return [...butterworth(side, order / 2, freq, sampleRate), ...butterworth(side, order / 2, freq, sampleRate)];
}

/** Betrag einer Biquad-Kaskade bei `freq`. */
export function sectionsMagnitude(sections: readonly Float64Array[], freq: number, sampleRate: number): number {
  const w = (2 * Math.PI * freq) / sampleRate, c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  let mag = 1;
  for (const [b0, b1, b2, a1, a2] of sections) {
    mag *= Math.hypot(b0 + b1 * c1 + b2 * c2, b1 * s1 + b2 * s2) / Math.hypot(1 + a1 * c1 + a2 * c2, a1 * s1 + a2 * s2);
  }
  return mag;
}

/** Länge der linearphasigen Weichen: rund 85 ms, damit auch 80 Hz sauber trennen. Latenz = halbe Länge. */
export function linearPhaseTaps(sampleRate: number): number { return sampleRate > 64000 ? 8192 : 4096; }

/** Linearphasige FIR mit dem Betragsgang der Kaskade; Verzögerung genau `taps / 2`. */
export function linearPhaseFir(sections: readonly Float64Array[], sampleRate: number): Float32Array {
  const taps = linearPhaseTaps(sampleRate), half = taps / 2, fft = new Radix2Fft(taps);
  const re = new Float64Array(taps), im = new Float64Array(taps), out = new Float32Array(taps);
  for (let i = 0; i <= half; i++) {
    const mag = sectionsMagnitude(sections, (i * sampleRate) / taps, sampleRate);
    // (−1)^i verschiebt die Impulsantwort um die halbe Länge.
    re[i] = i % 2 ? -mag : mag;
    if (i > 0 && i < half) re[taps - i] = re[i];
  }
  fft.inverse(re, im);
  for (let i = 0; i < taps; i++) {
    const x = (2 * Math.PI * i) / taps;
    out[i] = re[i] * (0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x));
  }
  return out;
}
