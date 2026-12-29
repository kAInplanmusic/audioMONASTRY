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
import { sineCycles } from '../fmEngine';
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
      const inv = 0.5 / total;
      for (; i < n && left > 0; i++, left--) {
        const s = sineCycles((total - left) * inv);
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
