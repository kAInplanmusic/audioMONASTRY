/**
 * syntisamplerMONK · einfache Effekte des Schicht-Synths
 * =====================================================
 * Sättigung → Chorus → Echo → Hall → Breite → Pegel. Alle Puffer liegen beim
 * Anlegen fest; Regler auf 0 umgehen ihre Stufe vollständig.
 */
import { sineCycles } from '../fmEngine';
import type { SyntiPatch } from './patch';

/** Stammfunktion von tanh: ln cosh x, ohne Überlauf. */
const lnCosh = (x: number): number => { const a = Math.abs(x); return a + Math.log1p(Math.exp(-2 * a)) - Math.LN2; };

/** tanh mit gemittelter Kennlinie zwischen zwei Samples – hält die Oberton-Rückfaltung klein. */
class Saturator {
  private x1 = 0;
  private f1 = 0;
  next(x: number): number {
    const f = lnCosh(x);
    const d = x - this.x1;
    const y = Math.abs(d) > 1e-4 ? (f - this.f1) / d : Math.tanh((x + this.x1) * 0.5);
    this.x1 = x; this.f1 = f;
    return y;
  }
}

/** Längen der acht Hall-Leitungen in ms (teilerfremd gewählt). */
const REVERB_MS = [29.7, 34.1, 38.9, 43.3, 50.9, 57.7, 64.3, 71.9];
const LINES = REVERB_MS.length;

type FxSettings = Pick<SyntiPatch, 'gain' | 'width' | 'drive' | 'chorus' | 'delay' | 'delayTime' | 'delayFb' | 'reverb' | 'reverbSize'>;

export class SynthFx {
  private p: FxSettings = { gain: 0.8, width: 1, drive: 0, chorus: 0, delay: 0, delayTime: 0.33, delayFb: 0.35, reverb: 0, reverbSize: 0.5 };
  private readonly satL = new Saturator();
  private readonly satR = new Saturator();
  private readonly chorusL: Float32Array;
  private readonly chorusR: Float32Array;
  private readonly echoL: Float32Array;
  private readonly echoR: Float32Array;
  private readonly lines: Float32Array[];
  private readonly linePos = new Int32Array(LINES);
  private readonly lineOut = new Float64Array(LINES);
  private readonly damp = new Float64Array(LINES);
  private readonly lineGain = new Float64Array(LINES);
  private chorusAt = 0;
  private chorusPhase = 0;
  private echoAt = 0;
  /** Geführte Werte (kein Knacksen beim Drehen). */
  private echoTime = 0.33 * 48000;
  private gain = 0.8;
  private width = 1;
  private dry = { drive: 0, chorus: 0, delay: 0, reverb: 0 };

  constructor(private readonly sampleRate: number) {
    this.chorusL = new Float32Array(Math.ceil(0.05 * sampleRate));
    this.chorusR = new Float32Array(this.chorusL.length);
    this.echoL = new Float32Array(Math.ceil(1.1 * sampleRate));
    this.echoR = new Float32Array(this.echoL.length);
    this.lines = REVERB_MS.map((ms) => new Float32Array(Math.round((ms / 1000) * sampleRate)));
    this.echoTime = 0.33 * sampleRate;
  }

  set(p: FxSettings): void {
    this.p = p;
    const seconds = 0.35 * 26 ** p.reverbSize;
    for (let l = 0; l < LINES; l++) this.lineGain[l] = 10 ** ((-3 * (this.lines[l].length / this.sampleRate)) / seconds);
  }

  reset(): void {
    this.chorusL.fill(0); this.chorusR.fill(0); this.echoL.fill(0); this.echoR.fill(0);
    for (const line of this.lines) line.fill(0);
    this.damp.fill(0);
  }

  /** Rechnet `n` Samples ab `at` an Ort und Stelle. */
  process(left: Float32Array, right: Float32Array, at: number, n: number): void {
    const p = this.p, s = this.dry;
    const smooth = 1 - Math.exp(-n / (0.012 * this.sampleRate));
    s.drive += (p.drive - s.drive) * smooth;
    s.chorus += (p.chorus - s.chorus) * smooth;
    s.delay += (p.delay - s.delay) * smooth;
    s.reverb += (p.reverb - s.reverb) * smooth;
    const end = at + n;
    if (s.drive > 0.001) {
      const pre = 1 + s.drive * s.drive * 24, post = 1 / Math.tanh(1 + s.drive * 2.4), wet = Math.min(1, s.drive * 8);
      for (let i = at; i < end; i++) {
        left[i] += (this.satL.next(left[i] * pre) * post * 0.7 - left[i]) * wet;
        right[i] += (this.satR.next(right[i] * pre) * post * 0.7 - right[i]) * wet;
      }
    }
    if (s.chorus > 0.001) this.chorus(left, right, at, end, s.chorus);
    if (s.delay > 0.001) this.echo(left, right, at, end, s.delay);
    if (s.reverb > 0.001) this.reverb(left, right, at, end, s.reverb);
    const gStep = ((p.gain - this.gain) * smooth) / n, wStep = ((p.width - this.width) * smooth) / n;
    for (let i = at; i < end; i++) {
      this.gain += gStep; this.width += wStep;
      const mid = (left[i] + right[i]) * 0.5, side = (left[i] - right[i]) * 0.5 * this.width;
      left[i] = (mid + side) * this.gain;
      right[i] = (mid - side) * this.gain;
    }
  }

  private chorus(left: Float32Array, right: Float32Array, at: number, end: number, amount: number): void {
    const size = this.chorusL.length, sr = this.sampleRate;
    const inc = 0.55 / sr;
    const wet = amount * 0.7, dry = 1 - amount * 0.3;
    for (let i = at; i < end; i++) {
      this.chorusL[this.chorusAt] = left[i];
      this.chorusR[this.chorusAt] = right[i];
      this.chorusPhase += inc;
      if (this.chorusPhase >= 1) this.chorusPhase -= 1;
      const dl = (0.013 + 0.005 * sineCycles(this.chorusPhase)) * sr;
      const dr = (0.016 + 0.006 * sineCycles(this.chorusPhase + 0.31)) * sr;
      left[i] = left[i] * dry + tap(this.chorusL, this.chorusAt, dl, size) * wet;
      right[i] = right[i] * dry + tap(this.chorusR, this.chorusAt, dr, size) * wet;
      if (++this.chorusAt >= size) this.chorusAt = 0;
    }
  }

  private echo(left: Float32Array, right: Float32Array, at: number, end: number, amount: number): void {
    const size = this.echoL.length;
    const target = Math.min(size - 4, this.p.delayTime * this.sampleRate);
    const slew = 1 / (0.08 * this.sampleRate);
    const fb = this.p.delayFb;
    for (let i = at; i < end; i++) {
      this.echoTime += (target - this.echoTime) * slew;
      const el = tap(this.echoL, this.echoAt, this.echoTime, size);
      const er = tap(this.echoR, this.echoAt, this.echoTime, size);
      // Seitenwechsel je Wiederholung.
      this.echoL[this.echoAt] = (left[i] + right[i]) * 0.5 + er * fb;
      this.echoR[this.echoAt] = el * fb;
      left[i] += el * amount * 0.8;
      right[i] += (er + el * 0.15) * amount * 0.8;
      if (++this.echoAt >= size) this.echoAt = 0;
    }
  }

  private reverb(left: Float32Array, right: Float32Array, at: number, end: number, amount: number): void {
    const { lines, linePos, lineOut, damp, lineGain } = this;
    for (let i = at; i < end; i++) {
      let sum = 0;
      for (let l = 0; l < LINES; l++) {
        const x = lines[l][linePos[l]];
        damp[l] += (x - damp[l]) * 0.62;
        lineOut[l] = damp[l] * lineGain[l];
        sum += lineOut[l];
      }
      // Householder-Mischung: energieerhaltend, dichter Nachhall.
      const mix = sum * (2 / LINES);
      let wl = 0, wr = 0;
      for (let l = 0; l < LINES; l++) {
        const input = l & 1 ? right[i] : left[i];
        lines[l][linePos[l]] = lineOut[l] - mix + input * 0.42 + 1e-20;
        if (++linePos[l] >= lines[l].length) linePos[l] = 0;
        if (l & 1) wr += l & 2 ? -lineOut[l] : lineOut[l]; else wl += l & 2 ? -lineOut[l] : lineOut[l];
      }
      left[i] = left[i] * (1 - amount * 0.35) + wl * amount * 0.6;
      right[i] = right[i] * (1 - amount * 0.35) + wr * amount * 0.6;
    }
  }
}

/** Verzögerter Wert mit linearer Zwischenlage. */
function tap(buf: Float32Array, at: number, delay: number, size: number): number {
  let pos = at - delay;
  if (pos < 0) pos += size;
  const i = pos | 0;
  const a = buf[i], b = buf[i + 1 >= size ? 0 : i + 1];
  return a + (b - a) * (pos - i);
}
