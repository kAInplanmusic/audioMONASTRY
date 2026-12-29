/**
 * syntisamplerMONK · Granular-Quelle (eigene Rechnung)
 * ===================================================
 * Eine Wolke je Stimme: kurze, weich ausgeblendete Körner aus einem Sample.
 *   - Position: Stelle im Sample, ab der gelesen wird
 *   - Korngröße, Dichte (Körner je Sekunde), Streuung (Ort und Zeitpunkt)
 *   - Tonhöhe je Korn, Breite (Körner verteilen sich im Stereobild)
 *   - Einfrieren: die Lesestelle bleibt stehen, sonst läuft sie im Originaltempo
 *
 * Allokationsfrei: feste Kornplätze; sind alle belegt, entfällt das neue Korn.
 */
import { SINE, SINE_SIZE } from '../fmEngine';
import { mipFor, readHermite, type SyntiSample } from './sampleData';

export interface GrainParams {
  /** 0..1 im Sample. */
  position: number;
  sizeMs: number;
  /** Körner je Sekunde. */
  density: number;
  spray: number;
  /** 0..1. */
  spread: number;
  freeze: boolean;
}

const GRAINS = 24;

/** Gemeinsame Obergrenze aller Wolken eines Synths: schützt den Audio-Thread bei vielen dichten Schichten. */
export class GrainBudget {
  used = 0;
  constructor(readonly max = 96) {}
}

export class GrainCloud {
  private readonly pos = new Float64Array(GRAINS);
  private readonly left = new Int32Array(GRAINS);
  private readonly total = new Int32Array(GRAINS);
  private readonly step = new Float64Array(GRAINS);
  private readonly level = new Int32Array(GRAINS);
  private readonly gainL = new Float64Array(GRAINS);
  private readonly gainR = new Float64Array(GRAINS);
  private next = 0;
  private elapsed = 0;
  private seed = 1;

  constructor(private readonly sampleRate: number, private readonly budget: GrainBudget = new GrainBudget()) {}

  start(seed: number): void {
    this.stop();
    this.next = 0;
    this.elapsed = 0;
    this.seed = seed | 1;
  }

  /** Alle Körner freigeben (Stimme beendet). */
  stop(): void {
    for (let g = 0; g < GRAINS; g++) if (this.left[g] > 0) { this.left[g] = 0; this.budget.used--; }
  }

  private random(): number {
    let x = this.seed;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    this.seed = x;
    return (x >>> 0) / 4294967296;
  }

  /** Schreibt `n` Samples stereo (überschreibt). `ratio` = Tonhöhenfaktor gegenüber dem Original. */
  render(outL: Float32Array, outR: Float32Array, n: number, sample: SyntiSample, p: GrainParams, ratio: number): void {
    for (let i = 0; i < n; i++) { outL[i] = 0; outR[i] = 0; }
    const length = sample.left[0].length;
    if (length < 16) return;
    const rateRatio = sample.sampleRate / this.sampleRate;
    const size = Math.max(32, Math.round((p.sizeMs / 1000) * this.sampleRate));
    const period = this.sampleRate / Math.max(0.5, p.density);
    const overlap = Math.min(GRAINS, size / period);
    const norm = 1.3 / Math.sqrt(Math.max(1, overlap * 0.75));
    let at = this.next;
    while (at < n) {
      this.spawn(Math.max(0, Math.floor(at)), n, length, size, ratio * rateRatio, norm, p, sample);
      at += Math.max(8, period * (1 + (this.random() - 0.5) * p.spray));
    }
    this.next = at - n;
    if (!p.freeze) {
      this.elapsed += n * rateRatio;
      if (this.elapsed >= length) this.elapsed -= length;
    }
    for (let g = 0; g < GRAINS; g++) {
      let left = this.left[g];
      if (left <= 0) continue;
      const total = this.total[g];
      const lvl = this.level[g];
      const dl = sample.left[lvl];
      const dr = sample.right ? sample.right[lvl] : null;
      const step = this.step[g];
      const gl = this.gainL[g], gr = this.gainR[g];
      let pos = this.pos[g];
      // Startversatz im Block steckt als Überlänge in `left`.
      let i = left > total ? left - total : 0;
      if (i > 0) left = total;
      // Fenster sin² über den halben Umlauf; Tabellenplatz bleibt in 0..SINE_SIZE/2.
      const inv = (0.5 * SINE_SIZE) / total;
      // Liegt der ganze Abschnitt im Klang, entfallen die Randprüfungen.
      const count = Math.min(n - i, left), last = pos + step * count;
      if (Math.min(pos, last) >= 1 && Math.max(pos, last) < dl.length - 3) {
        for (const end = i + count; i < end; i++, left--) {
          const x = (total - left) * inv, k = x | 0, f = SINE[k] + (SINE[k + 1] - SINE[k]) * (x - k), w = f * f;
          const p0 = pos | 0, t = pos - p0;
          const y0 = dl[p0 - 1], y1 = dl[p0], y2 = dl[p0 + 1], c = (y2 - y0) * 0.5, v = y1 - y2, b = c + v, d = b + v + (dl[p0 + 2] - y1) * 0.5;
          const a = (((d * t - (b + d)) * t + c) * t + y1) * w;
          outL[i] += a * gl;
          if (dr) {
            const z0 = dr[p0 - 1], z1 = dr[p0], z2 = dr[p0 + 1], e = (z2 - z0) * 0.5, u = z1 - z2, h = e + u, q = h + u + (dr[p0 + 2] - z1) * 0.5;
            outR[i] += (((q * t - (h + q)) * t + e) * t + z1) * w * gr;
          } else outR[i] += a * gr;
          pos += step;
        }
      }
      for (; i < n && left > 0; i++, left--) {
        const x = (total - left) * inv, k = x | 0, s = SINE[k] + (SINE[k + 1] - SINE[k]) * (x - k);
        const w = s * s;
        const a = readHermite(dl, pos) * w;
        outL[i] += a * gl;
        outR[i] += (dr ? readHermite(dr, pos) * w : a) * gr;
        pos += step;
      }
      this.pos[g] = pos;
      this.left[g] = left;
      if (left <= 0) this.budget.used--;
    }
  }

  private spawn(offset: number, n: number, length: number, size: number, step: number, norm: number, p: GrainParams, sample: SyntiSample): void {
    let slot = -1;
    for (let g = 0; g < GRAINS; g++) if (this.left[g] <= 0) { slot = g; break; }
    if (slot < 0 || offset >= n || this.budget.used >= this.budget.max) return;
    this.budget.used++;
    const spray = (this.random() * 2 - 1) * p.spray * 0.5 * sample.sampleRate;
    const span = Math.max(1, length - size * Math.abs(step));
    let start = p.position * span + this.elapsed + spray;
    start -= Math.floor(start / span) * span;
    const level = mipFor(sample, step);
    const scale = 1 / 2 ** level;
    const pan = (this.random() * 2 - 1) * p.spread;
    this.total[slot] = size;
    this.left[slot] = size + offset;
    this.level[slot] = level;
    this.pos[slot] = start * scale;
    this.step[slot] = step * scale;
    this.gainL[slot] = norm * Math.sqrt(1 - pan);
    this.gainR[slot] = norm * Math.sqrt(1 + pan);
  }
}
