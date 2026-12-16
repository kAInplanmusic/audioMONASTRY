/**
 * spatialMONK · Bass-Management (SP-P1-05)
 * ========================================
 * Linkwitz-Riley 4. Ordnung (24 dB/Okt.) = je Zweig zwei kaskadierte
 * Butterworth-Biquads (Q = 1/√2) aus `designLinkwitzRileyCrossover`.
 * Eigenschaften (Tests: `tests/spatialBassManagement.test.ts`):
 *  - Tiefpass und Hochpass sind bei jeder Frequenz phasengleich, beide −6 dB
 *    bei fc; ihre Summe ist ein Allpass 2. Ordnung ⇒ Betrag exakt 1
 *    (pegelneutral), Phase identisch für jeden Satelliten (kein Kammfilter).
 *  - IIR, keine Vorschau: 0 Samples PDC; Gruppenlaufzeit ist Teil des Allpass
 *    und wird in `spatialOutputPdc` (`v2Pdc.ts`) nur ausgewiesen.
 *  - Linear: Sub = LP(Σ Satelliten) ist identisch zu Σ LP(Satellit) und
 *    spart Rechenzeit. Keine Allokation in `process*`.
 */
import { designLinkwitzRileyCrossover } from '../../output/OutputConfig';

export const SPATIAL_CROSSOVER_HZ = 80;

type Coefs = readonly [number, number, number, number, number];

/** LR4-Zweig: zwei identische Biquads, Zustand in einem Float64Array (8 Werte). */
export class Lr4Filter {
  private readonly c: Coefs;
  private readonly s = new Float64Array(8);
  constructor(sampleRate: number, kind: 'lowpass' | 'highpass', crossoverHz = SPATIAL_CROSSOVER_HZ) {
    const d = designLinkwitzRileyCrossover(sampleRate, crossoverHz);
    this.c = (kind === 'lowpass' ? d.lowpass : d.highpass) as unknown as Coefs;
  }
  reset(): void { this.s.fill(0); }
  /** In-place oder `src` → `dst` (gleiche Länge). */
  process(src: Float32Array, dst: Float32Array, frames = src.length): void {
    const [b0, b1, b2, a1, a2] = this.c, s = this.s;
    let x1 = s[0], x2 = s[1], y1 = s[2], y2 = s[3], u1 = s[4], u2 = s[5], v1 = s[6], v2 = s[7];
    for (let i = 0; i < frames; i++) {
      const x = src[i];
      let y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      if (!(y === y) || y === Infinity || y === -Infinity) y = 0;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      let v = b0 * y + b1 * u1 + b2 * u2 - a1 * v1 - a2 * v2;
      if (!(v === v) || v === Infinity || v === -Infinity) v = 0;
      u2 = u1; u1 = y; v2 = v1; v1 = v;
      dst[i] = v;
    }
    const den = (n: number) => (Math.abs(n) < 1e-30 ? 0 : n);
    s[0] = den(x1); s[1] = den(x2); s[2] = den(y1); s[3] = den(y2);
    s[4] = den(u1); s[5] = den(u2); s[6] = den(v1); s[7] = den(v2);
  }
}

/** Komplexe Übertragung eines LR4-Zweigs bei `hz` (Analyse/Tests, nicht im Audio-Thread). */
export function lr4Response(sampleRate: number, kind: 'lowpass' | 'highpass', hz: number,
  crossoverHz = SPATIAL_CROSSOVER_HZ): { re: number; im: number } {
  const d = designLinkwitzRileyCrossover(sampleRate, crossoverHz);
  const [b0, b1, b2, a1, a2] = kind === 'lowpass' ? d.lowpass : d.highpass;
  const w = 2 * Math.PI * hz / sampleRate;
  const c1 = Math.cos(w), s1 = -Math.sin(w), c2 = Math.cos(2 * w), s2 = -Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2, ni = b1 * s1 + b2 * s2;
  const dr = 1 + a1 * c1 + a2 * c2, di = a1 * s1 + a2 * s2;
  const den = dr * dr + di * di;
  const hr = (nr * dr + ni * di) / den, hi = (ni * dr - nr * di) / den;
  // Zwei Biquads in Serie ⇒ Quadrat.
  return { re: hr * hr - hi * hi, im: 2 * hr * hi };
}

/**
 * Sub-Zuordnung je Busskanal: nächster Sub nach Position (Haupt-Thread, aus dem
 * Raumplan). Ohne Subs leer; mit einem Sub alles auf 0.
 */
export function subAssignmentForPlan(plan: {
  satellites: readonly { positionM: { x: number; y: number }; outputChannel: number | null }[];
  subwoofers: readonly { positionM: { x: number; y: number } }[];
}): number[] {
  const subs = plan.subwoofers;
  const out = new Array<number>(plan.satellites.length).fill(0);
  if (subs.length < 2) return subs.length ? out : [];
  for (const s of plan.satellites) {
    if (s.outputChannel === null) continue;
    let best = 0, bestD = Infinity;
    subs.forEach((sub, k) => {
      const d = Math.hypot(sub.positionM.x - s.positionM.x, sub.positionM.y - s.positionM.y);
      if (d < bestD - 1e-9) { bestD = d; best = k; }
    });
    out[s.outputChannel] = best;
  }
  return out;
}

/**
 * Standard ohne Positionsangabe: Busskanäle sind nach Azimut sortiert (0° vorn,
 * im Uhrzeigersinn) ⇒ erste Hälfte rechts → Sub 1, zweite Hälfte links → Sub 0.
 */
export function defaultSubAssignment(satellites: number, subs: number): number[] {
  if (subs <= 0) return [];
  return Array.from({ length: satellites }, (_, c) => (subs < 2 ? 0 : c < satellites / 2 ? 1 : 0));
}
