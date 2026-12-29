/**
 * syntisamplerMONK · Klangdaten im Worklet
 * =======================================
 * Dekodierte Samples liegen als Originalspur plus halbierte Fassungen vor. Wird
 * ein Klang höher gespielt, liest die Stimme aus der passenden halbierten
 * Fassung – sonst faltete der obere Frequenzbereich zurück.
 */
export interface SyntiSample {
  /** Stufe 0 = Original, Stufe n = 2^n-fach verlangsamte Abtastung. */
  left: Float32Array[];
  right: Float32Array[] | null;
  sampleRate: number;
}

const MIP_LEVELS = 4;
/** Über dieser Länge (s) nur das Original: Ganze Titel werden nicht mehrere Oktaven hochgespielt. */
const MIP_MAX_SECONDS = 45;
const TAPS = 31;
const FIR = (() => {
  const h = new Float64Array(TAPS);
  const mid = (TAPS - 1) / 2;
  let sum = 0;
  for (let i = 0; i < TAPS; i++) {
    const x = i - mid;
    // Grenze knapp unter der halben neuen Abtastrate, Blackman-Fenster.
    const s = x === 0 ? 0.45 : Math.sin(Math.PI * 0.45 * x) / (Math.PI * x);
    h[i] = s * (0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (TAPS - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (TAPS - 1)));
    sum += h[i];
  }
  return h.map((v) => v / sum);
})();

function halve(x: Float32Array): Float32Array {
  const out = new Float32Array(Math.ceil(x.length / 2));
  const mid = (TAPS - 1) / 2;
  for (let i = 0; i < out.length; i++) {
    let s = 0;
    for (let k = 0; k < TAPS; k++) {
      const j = i * 2 + k - mid;
      if (j >= 0 && j < x.length) s += x[j] * FIR[k];
    }
    out[i] = s;
  }
  return out;
}

/** Baut die Stufen im Haupt-Thread (nie im Audio-Thread). Die Eingangsspuren werden übernommen. */
export function buildSyntiSample(left: Float32Array, right: Float32Array | null, sampleRate: number): SyntiSample {
  const chain = (x: Float32Array): Float32Array[] => {
    const levels = [x];
    if (x.length / sampleRate > MIP_MAX_SECONDS) return levels;
    while (levels.length < MIP_LEVELS && levels[levels.length - 1].length > 64) levels.push(halve(levels[levels.length - 1]));
    return levels;
  };
  return { left: chain(left), right: right ? chain(right) : null, sampleRate };
}

/** Passende Stufe für eine Leseschrittweite (Original-Samples je Ausgabe-Sample). */
export function mipFor(sample: SyntiSample, step: number): number {
  let level = 0;
  let s = Math.abs(step);
  while (s > 1.42 && level < sample.left.length - 1) { s *= 0.5; level++; }
  return level;
}

/** Vier-Punkt-Interpolation; außerhalb der Daten Stille. */
export function readHermite(d: Float32Array, pos: number): number {
  const i = Math.floor(pos);
  if (i < -1 || i >= d.length) return 0;
  const f = pos - i;
  const y1 = i >= 0 ? d[i] : 0;
  const y2 = i + 1 < d.length ? d[i + 1] : 0;
  const y0 = i >= 1 ? d[i - 1] : 0;
  const y3 = i + 2 < d.length ? d[i + 2] : 0;
  const c = (y2 - y0) * 0.5;
  const v = y1 - y2;
  const w = c + v;
  const a = w + v + (y3 - y1) * 0.5;
  return ((a * f - (w + a)) * f + c) * f + y1;
}
