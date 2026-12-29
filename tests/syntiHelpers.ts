/** Messhilfen für syntisamplerMONK-Tests. */
import { SyntiBank } from '../src/core/instrument/synti/syntiBank';
import { DX7_PRESETS } from '../src/core/instrument/dx7Presets';
import { sanitizePatch, type SyntiPatch } from '../src/core/instrument/synti/patch';
import { buildSyntiSample, type SyntiSample } from '../src/core/instrument/synti/sampleData';
import { createSyntiTables } from '../src/core/instrument/synti/tables';
import { renderTexture } from '../src/core/instrument/synti/textures';

export const SR = 48000;
export const BLOCK = 128;
export const rms = (x: ArrayLike<number>, from = 0, to = x.length): number => {
  let s = 0;
  for (let i = Math.round(from); i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
};
export const peak = (x: ArrayLike<number>, from = 0, to = x.length): number => {
  let p = 0;
  for (let i = Math.round(from); i < to; i++) p = Math.max(p, Math.abs(x[i]));
  return p;
};
/** Amplitude einer Frequenz (Goertzel, Hann-Fenster). */
export function amplitudeAt(x: ArrayLike<number>, hz: number, sampleRate = SR, from = 0, length = x.length - from): number {
  const w = (2 * Math.PI * hz) / sampleRate;
  let re = 0, im = 0, win = 0;
  for (let i = 0; i < length; i++) {
    const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / length);
    re += x[from + i] * h * Math.cos(w * i); im += x[from + i] * h * Math.sin(w * i); win += h;
  }
  return (2 * Math.hypot(re, im)) / win;
}

/** Leistungsspektrum (Blackman-Harris, Länge = Zweierpotenz). */
export function spectrum(x: ArrayLike<number>, from: number, n: number): Float64Array {
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const p = (2 * Math.PI * i) / n;
    re[i] = x[from + i] * (0.35875 - 0.48829 * Math.cos(p) + 0.14128 * Math.cos(2 * p) - 0.01168 * Math.cos(3 * p));
  }
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, half = len >> 1;
    for (let k = 0; k < half; k++) {
      const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
      for (let i = k; i < n; i += len) {
        const j = i + half, xr = re[j] * wr - im[j] * wi, xi = re[j] * wi + im[j] * wr;
        re[j] = re[i] - xr; im[j] = im[i] - xi; re[i] += xr; im[i] += xi;
      }
    }
  }
  const out = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) out[i] = re[i] * re[i] + im[i] * im[i];
  return out;
}

/** Anteil der Leistung abseits der Obertöne von `hz`, in dB (Maß für Rückfaltung). */
export function inharmonicDb(x: ArrayLike<number>, hz: number, from: number, n = 16384, sampleRate = SR): number {
  const s = spectrum(x, from, n);
  let harmonic = 0, other = 0;
  for (let b = 8; b < s.length; b++) {
    const f = (b * sampleRate) / n;
    const d = Math.abs(f - Math.round(f / hz) * hz) * n / sampleRate;
    if (d <= 6 && Math.round(f / hz) > 0) harmonic += s[b]; else other += s[b];
  }
  return 10 * Math.log10(other / harmonic);
}

/** Spektraler Schwerpunkt in Hz. */
export function centroid(x: ArrayLike<number>, from = 0, n = 8192, sampleRate = SR): number {
  const s = spectrum(x, from, n);
  let a = 0, b = 0;
  for (let i = 1; i < s.length; i++) { a += s[i] * i; b += s[i]; }
  return ((a / b) * sampleRate) / n;
}

let tables: Float32Array | null = null;
const textures = new Map<string, SyntiSample>();
export function texture(url: string): SyntiSample {
  let t = textures.get(url);
  if (!t) { const c = renderTexture(url)!; t = buildSyntiSample(c[0], c[1], SR); textures.set(url, t); }
  return t;
}

export function bankWith(patchLike: Record<string, unknown> | SyntiPatch = {}): SyntiBank {
  const bank = new SyntiBank(SR, BLOCK);
  const patch = sanitizePatch(patchLike);
  tables ??= createSyntiTables();
  bank.handle({ kind: 'tables', data: tables });
  for (const l of patch.layers) if (l.source === 'grain' || l.source === 'sample') bank.handle({ kind: 'sample', id: l.sample.url, sample: texture(l.sample.url) });
  bank.handle({ kind: 'patch', patch, fm: patch.layers.map((l) => (l.source === 'fm' ? l.fmPatch ?? DX7_PRESETS[l.fm] ?? null : null)) });
  return bank;
}

export interface Rendered { left: Float32Array; right: Float32Array; activeBlocks: number }
/** Rechnet `seconds`; `at` = Aktionen vor dem Block, der diese Zeit enthält. */
export function run(bank: SyntiBank, seconds: number, at: [number, () => void][] = []): Rendered {
  const blocks = Math.ceil((seconds * SR) / BLOCK);
  const left = new Float32Array(blocks * BLOCK), right = new Float32Array(blocks * BLOCK);
  let activeBlocks = 0, next = 0;
  for (let b = 0; b < blocks; b++) {
    while (next < at.length && at[next][0] * SR < (b + 1) * BLOCK) at[next++][1]();
    if (bank.render(BLOCK)) { activeBlocks++; left.set(bank.left, b * BLOCK); right.set(bank.right, b * BLOCK); }
  }
  return { left, right, activeBlocks };
}

export function playNote(patchLike: Record<string, unknown>, seconds = 0.5, note = 60, velocity = 0.8): Rendered {
  const bank = bankWith(patchLike);
  bank.handle({ kind: 'note', on: true, note, velocity });
  return run(bank, seconds);
}
