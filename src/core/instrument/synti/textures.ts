/**
 * syntisamplerMONK · eingebaute Texturen für Granular- und Sample-Schichten
 * ========================================================================
 * Vier selbst berechnete Klänge (Grundton C4, 4 s, stereo), damit Granular ohne
 * fremdes Material sofort klingt. Eigene Klänge kommen aus der Bibliothek.
 */
export const TEXTURES = [
  { url: 'intern:chor', name: 'Textur Chor' },
  { url: 'intern:glas', name: 'Textur Glas' },
  { url: 'intern:luft', name: 'Textur Luft' },
  { url: 'intern:saite', name: 'Textur Saite' },
] as const;

const SECONDS = 4;
const STEP = 64;
const C4 = 261.6256;

function noise(seed: number): () => number {
  let x = seed;
  return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; return (x >>> 0) / 2147483648 - 1; };
}

/** Obertöne mit eigenem Hüllkurvenverlauf je Kanal. */
function additive(sampleRate: number, seed: number, partials: { ratio: number; amp: number; decay: number; drift: number }[]): [Float32Array, Float32Array] {
  const n = SECONDS * sampleRate;
  const out: [Float32Array, Float32Array] = [new Float32Array(n), new Float32Array(n)];
  const rnd = noise(seed);
  for (const p of partials) {
    if (p.ratio * C4 > sampleRate * 0.45) continue;
    for (const ch of out) {
      const start = rnd() * Math.PI, rate = 0.2 + Math.abs(rnd()) * 0.9, inc = (2 * Math.PI * C4 * p.ratio) / sampleRate;
      let c = Math.cos(start), s = Math.sin(start), g = 0;
      // Drehzeiger statt sin() je Sample; Verlauf alle 64 Samples neu, Pegel linear geführt.
      for (let i = 0; i < n; i += STEP) {
        const t = (i + STEP) / sampleRate;
        const w = inc * (1 + p.drift * Math.sin(2 * Math.PI * rate * t + start));
        const rc = Math.cos(w), rs = Math.sin(w);
        const target = p.amp * (0.7 + 0.3 * Math.sin(2 * Math.PI * rate * 1.7 * t + start)) * Math.exp(-t * p.decay);
        if (i === 0) g = target;
        const dg = (target - g) / STEP;
        for (let k = i; k < i + STEP && k < n; k++) {
          ch[k] += s * g;
          g += dg;
          const nc = c * rc - s * rs;
          s = s * rc + c * rs;
          c = nc;
        }
      }
    }
  }
  return out;
}

function normalize(ch: [Float32Array, Float32Array]): [Float32Array, Float32Array] {
  let peak = 1e-9;
  for (const x of ch) for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  for (const x of ch) for (let i = 0; i < x.length; i++) x[i] *= 0.7 / peak;
  return ch;
}

/** Rechnet eine Textur; `null` bei unbekanntem Verweis. */
export function renderTexture(url: string, sampleRate = 48000): [Float32Array, Float32Array] | null {
  if (url === 'intern:chor') {
    // Formanten eines offenen Vokals über einer Obertonreihe.
    const partials = Array.from({ length: 24 }, (_, i) => {
      const hz = (i + 1) * C4;
      const f = Math.exp(-(((hz - 700) / 260) ** 2)) + 0.6 * Math.exp(-(((hz - 1150) / 300) ** 2)) + 0.25 * Math.exp(-(((hz - 2900) / 500) ** 2));
      return { ratio: i + 1, amp: (f + 0.12) / Math.sqrt(i + 1), decay: 0, drift: 0.004 };
    });
    return normalize(additive(sampleRate, 101, partials));
  }
  if (url === 'intern:glas') {
    const ratios = [1, 2.76, 5.4, 8.93, 11.34, 3.01, 6.27];
    return normalize(additive(sampleRate, 202, ratios.map((ratio, i) => ({ ratio, amp: 1 / (1 + i * 0.6), decay: 0.15 + i * 0.12, drift: 0.0006 }))));
  }
  if (url === 'intern:luft') {
    const n = SECONDS * sampleRate;
    const channel = (seed: number): Float32Array => {
      const rnd = noise(seed), out = new Float32Array(n);
      // Rauschen durch drei schmale Resonanzen (Grundton, Quinte, Oktave).
      for (const [ratio, amp] of [[1, 1], [1.5, 0.5], [2, 0.6], [4, 0.3]] as const) {
        const w = (2 * Math.PI * C4 * ratio) / sampleRate, r = Math.exp((-Math.PI * 14 * ratio) / sampleRate);
        let y1 = 0, y2 = 0;
        for (let i = 0; i < n; i++) {
          const y = rnd() * (1 - r) + 2 * r * Math.cos(w) * y1 - r * r * y2;
          y2 = y1; y1 = y;
          out[i] += y * amp;
        }
      }
      return out;
    };
    return normalize([channel(303), channel(909)]);
  }
  if (url === 'intern:saite') {
    const partials = Array.from({ length: 28 }, (_, i) => {
      const h = i + 1;
      return { ratio: h * Math.sqrt(1 + 0.00025 * h * h), amp: Math.abs(Math.sin(Math.PI * h * 0.17)) / h, decay: 0.25 + h * 0.09, drift: 0 };
    });
    return normalize(additive(sampleRate, 404, partials));
  }
  return null;
}
