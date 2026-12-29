/**
 * spatialMONK · HRIR-Satz für den Binaural-Monitor (TODO 5.2).
 *
 * Gemessene Kopfbezogene Impulsantworten (MIT KEMAR compact, Elevation 0°),
 * Azimut 0..180° in 5°-Schritten; die linke Hälfte entsteht durch Spiegelung
 * (Ohren tauschen). Konvention wie `binauralGeometry`: 0° vorn, +90° rechts.
 * 48/96 kHz liegen fertig resampelt im Asset; andere Raten werden beim Laden
 * (Steuerpfad, nie im Audio-Callback) per Kaiser-Sinc aus dem 96-kHz-Satz
 * abgeleitet. Leistung: Diffusfeld-Mittel (alle Richtungen, beide Ohren) = 1.
 */
import { KEMAR_AZIMUTH_COUNT, KEMAR_AZIMUTH_STEP_DEG, KEMAR_COMPACT_HRIR, type KemarHrirBlob } from './kemarCompactHrir';

export interface HrirSet {
  readonly sampleRate: number;
  readonly taps: number;
  readonly stepDeg: number;
  /** Eigene Kopfprofile (SOFA) sind nicht spiegelgleich: `kernels` laufen dann 0..360° statt 0..180°. */
  readonly fullCircle?: boolean;
  /** [azimutIndex 0..180° bzw. 0..360°][ohr 0=links,1=rechts] */
  readonly kernels: readonly (readonly [Float32Array, Float32Array])[];
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 ohne `atob` (im AudioWorkletGlobalScope nicht vorhanden). */
export function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/=+$/, '');
  const out = new Uint8Array(Math.floor(clean.length * 3 / 4));
  let bits = 0, acc = 0, o = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64.indexOf(clean[i]);
    if (v < 0) throw new RangeError('Invalid base64');
    acc = (acc << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 0xff; }
  }
  return out;
}

function decodeBlob(blob: KemarHrirBlob): HrirSet {
  const bytes = decodeBase64(blob.int16Base64);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength !== KEMAR_AZIMUTH_COUNT * 2 * blob.taps * 2) throw new RangeError('HRIR asset size mismatch');
  const kernels: [Float32Array, Float32Array][] = [];
  let off = 0;
  for (let a = 0; a < KEMAR_AZIMUTH_COUNT; a++) {
    const pair: [Float32Array, Float32Array] = [new Float32Array(blob.taps), new Float32Array(blob.taps)];
    for (let e = 0; e < 2; e++) for (let n = 0; n < blob.taps; n++, off += 2) pair[e][n] = view.getInt16(off, true) * blob.scale;
    kernels.push(pair);
  }
  return { sampleRate: blob.sampleRate, taps: blob.taps, stepDeg: KEMAR_AZIMUTH_STEP_DEG, kernels };
}

function besselI0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 40; k++) { term *= (x / (2 * k)) ** 2; sum += term; if (term < 1e-12 * sum) break; }
  return sum;
}

/** Bandbegrenzte Umrechnung eines Kerns (Kaiser-Sinc, β = 8.6, ±32 Quellsamples). */
export function resampleKernel(src: Float32Array, srcRate: number, dstRate: number, taps: number): Float32Array {
  const ratio = dstRate / srcRate, cutoff = Math.min(1, ratio), half = 32, beta = 8.6, i0b = besselI0(beta);
  const out = new Float32Array(taps);
  for (let n = 0; n < taps; n++) {
    const t = n / ratio;
    let acc = 0;
    for (let k = Math.max(0, Math.ceil(t - half)); k <= Math.min(src.length - 1, Math.floor(t + half)); k++) {
      const d = t - k, r = d / half;
      const w = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
      const x = Math.PI * d * cutoff;
      acc += src[k] * (Math.abs(x) < 1e-9 ? 1 : Math.sin(x) / x) * cutoff * w;
    }
    out[n] = acc;
  }
  const fade = Math.max(1, taps >> 3);
  for (let i = 1; i <= fade; i++) out[taps - fade + i - 1] *= 0.5 * (1 + Math.cos(Math.PI * i / fade));
  return out;
}

const cache = new Map<number, HrirSet>();

/** HRIR-Satz für die Kontext-Rate (8–192 kHz). Nur im Steuerpfad aufrufen. */
export function loadKemarHrirSet(sampleRate: number): HrirSet {
  if (!Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) throw new RangeError('Invalid sample rate');
  const hit = cache.get(sampleRate);
  if (hit) return hit;
  const exact = KEMAR_COMPACT_HRIR.find((b) => b.sampleRate === sampleRate);
  let set: HrirSet;
  if (exact) set = decodeBlob(exact);
  else {
    const base = decodeBlob(KEMAR_COMPACT_HRIR.reduce((a, b) => (b.sampleRate > a.sampleRate ? b : a)));
    const taps = Math.max(32, Math.ceil(base.taps * sampleRate / base.sampleRate));
    const kernels = base.kernels.map(([l, r]) => [resampleKernel(l, base.sampleRate, sampleRate, taps),
      resampleKernel(r, base.sampleRate, sampleRate, taps)] as [Float32Array, Float32Array]);
    // Leistung skaliert mit der Rate (Impuls über mehr Samples): auf Diffusfeld = 1 nachnormieren.
    let energy = 0, weight = 0;
    kernels.forEach(([l, r], a) => {
      const w = a === 0 || a === kernels.length - 1 ? 1 : 2;
      let e = 0; for (let n = 0; n < taps; n++) e += l[n] * l[n] + r[n] * r[n];
      energy += w * e / 2; weight += w;
    });
    const g = 1 / Math.sqrt(energy / weight);
    for (const [l, r] of kernels) for (let n = 0; n < taps; n++) { l[n] *= g; r[n] *= g; }
    set = { sampleRate, taps, stepDeg: base.stepDeg, kernels };
  }
  cache.set(sampleRate, set);
  return set;
}

/**
 * HRIR für einen beliebigen Azimut (Grad, 0 vorn, +rechts): lineare
 * Interpolation zwischen den beiden benachbarten Messrichtungen, linke
 * Hälfte gespiegelt (bei `fullCircle` gemessen). Schreibt in `outL`/`outR` (Länge ≥ taps), allokiert nicht.
 */
export function hrirForAzimuthInto(set: HrirSet, azimuthDeg: number, outL: Float32Array, outR: Float32Array): void {
  if (!Number.isFinite(azimuthDeg)) throw new RangeError('Invalid azimuth');
  const wrapped = ((azimuthDeg + 180) % 360 + 360) % 360 - 180;
  const mirror = !set.fullCircle && wrapped < 0;
  const pos = (set.fullCircle ? (wrapped + 360) % 360 : Math.abs(wrapped)) / set.stepDeg;
  const last = set.kernels.length - 1;
  const i0 = Math.min(last, Math.floor(pos)), next = i0 + 1, f = Math.min(1, pos - i0);
  const i1 = next <= last ? next : set.fullCircle ? 0 : last;
  const [a0, a1] = set.kernels[i0], [b0, b1] = set.kernels[i1];
  const dl = mirror ? outR : outL, dr = mirror ? outL : outR;
  for (let n = 0; n < set.taps; n++) {
    dl[n] = a0[n] + (b0[n] - a0[n]) * f;
    dr[n] = a1[n] + (b1[n] - a1[n]) * f;
  }
  for (let n = set.taps; n < outL.length; n++) outL[n] = 0;
  for (let n = set.taps; n < outR.length; n++) outR[n] = 0;
}
