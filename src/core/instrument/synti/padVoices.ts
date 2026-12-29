/**
 * syntisamplerMONK · Pad-Stimmen (Sampler und MPC)
 * ===============================================
 * Spielt Ausschnitte dekodierter Samples: Start/Ende (Slice), Loop mit
 * Überblendung, rückwärts, Tonhöhe, Pegel, Panorama. Ein Pad schneidet sich
 * selbst ab; ohne freie Stimme weicht die älteste. Allokationsfrei.
 *
 * Rechnet in „Abspiel-Koordinaten“ q (0 = erster gehörter Wert). Rückwärts ist
 * nur eine andere Abbildung q → Stelle im Sample, die Schleife gilt für beide
 * Richtungen gleich.
 */
import { mipFor, readHermite, type SyntiSample } from './sampleData';

export interface PadSpec {
  /** Klang (URL) des Pads. */
  id: string;
  /** Ausschnitt 0..1 im Sample. */
  start: number;
  end: number;
  loop: boolean;
  /** Schleife 0..1 im Sample, liegt im Ausschnitt. */
  loopStart: number;
  loopEnd: number;
  /** Überblendung der Schleife in ms. */
  crossMs: number;
  reverse: boolean;
  /** Halbtöne. */
  pitch: number;
  level: number;
  pan: number;
}

const VOICES = 24;
/** Kürzeste Überblendung/Blende gegen Knackser. */
const DECLICK = 0.003;

class PadVoice {
  slot = -1;
  sample: SyntiSample | null = null;
  serial = 0;
  bySequencer = false;
  loop = false;
  q = 0;
  step = 1;
  /** Länge des Ausschnitts, Schleife und Überblendung in Quell-Samples. */
  length = 0;
  loopFrom = 0;
  loopTo = 0;
  cross = 0;
  /** Nach dem ersten Rücksprung ohne Vorlauf-Material: Blende am Schleifenanfang. */
  headFade = false;
  looped = false;
  base = 0;
  dir = 1;
  mip = 0;
  scale = 1;
  gainL = 0;
  gainR = 0;
  /** 1 = klingt; fällt nach dem Stopp auf 0. */
  fade = 1;
  stopping = false;
  fadeIn = 0;
}

export class PadVoices {
  private readonly voices = Array.from({ length: VOICES }, () => new PadVoice());
  private serial = 0;

  constructor(private readonly sampleRate: number) {}

  get active(): number {
    let n = 0;
    for (let i = 0; i < VOICES; i++) if (this.voices[i].slot >= 0) n++;
    return n;
  }

  /** Läuft dieses Pad gerade in der Schleife? */
  isLooping(slot: number): boolean {
    for (let i = 0; i < VOICES; i++) {
      const v = this.voices[i];
      if (v.slot === slot && v.loop && !v.stopping) return true;
    }
    return false;
  }

  stop(slot: number): void {
    for (let i = 0; i < VOICES; i++) if (this.voices[i].slot === slot) this.voices[i].stopping = true;
  }

  stopAll(onlySequencer = false): void {
    for (let i = 0; i < VOICES; i++) {
      const v = this.voices[i];
      if (v.slot >= 0 && (!onlySequencer || v.bySequencer)) v.stopping = true;
    }
  }

  start(slot: number, spec: PadSpec, sample: SyntiSample, velocity: number, semis: number, bySequencer: boolean): void {
    this.stop(slot);
    let v = this.voices[0];
    for (let i = 0; i < VOICES; i++) {
      const c = this.voices[i];
      if (c.slot < 0) { v = c; break; }
      if (c.serial < v.serial) v = c;
    }
    const total = sample.left[0].length;
    const from = Math.floor(Math.max(0, Math.min(1, spec.start)) * total);
    const to = Math.ceil(Math.max(0, Math.min(1, spec.end)) * total);
    const length = to - from;
    if (length < 2) return;
    v.slot = slot;
    v.sample = sample;
    v.serial = ++this.serial;
    v.bySequencer = bySequencer;
    v.q = 0;
    v.step = 2 ** ((spec.pitch + semis) / 12) * (sample.sampleRate / this.sampleRate);
    v.mip = mipFor(sample, v.step);
    v.scale = 1 / 2 ** v.mip;
    v.length = length;
    v.dir = spec.reverse ? -1 : 1;
    v.base = spec.reverse ? to - 1 : from;
    v.looped = false;
    const ls = Math.max(from, Math.min(to, Math.round(spec.loopStart * total)));
    const le = Math.max(from, Math.min(to, Math.round(spec.loopEnd * total)));
    const size = le - ls;
    const min = DECLICK * sample.sampleRate;
    v.loop = spec.loop && size > min * 2;
    if (v.loop) {
      v.loopFrom = spec.reverse ? to - le : ls - from;
      v.loopTo = v.loopFrom + size;
      // Material vor dem Schleifenanfang (auch außerhalb des Ausschnitts) trägt die Überblendung.
      const available = spec.reverse ? total - le : ls;
      const wanted = Math.min(size * 0.5, Math.max(min, (spec.crossMs / 1000) * sample.sampleRate));
      v.headFade = available < min;
      v.cross = v.headFade ? min : Math.min(wanted, available);
    }
    const g = Math.max(0, Math.min(1, velocity)) * spec.level * 0.9;
    const pan = Math.max(-1, Math.min(1, spec.pan));
    v.gainL = g * Math.min(1, 1 - pan);
    v.gainR = g * Math.min(1, 1 + pan);
    v.fade = 1;
    v.stopping = false;
    // Am echten Sample-Anfang bleibt der Anschlag scharf, mitten im Klang 1 ms Blende.
    v.fadeIn = spec.reverse || from > 0 ? Math.round(0.001 * this.sampleRate) : 0;
  }

  render(outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    for (let i = 0; i < VOICES; i++) if (this.voices[i].slot >= 0) this.renderVoice(this.voices[i], outL, outR, from, to);
  }

  private renderVoice(v: PadVoice, outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    const sample = v.sample!;
    const dl = sample.left[v.mip];
    const dr = sample.right ? sample.right[v.mip] : null;
    const { base, dir, scale, step, cross } = v;
    const fadeStep = 1 / (DECLICK * this.sampleRate);
    // Ohne Loop am Ende des Ausschnitts ausblenden (nicht am Dateiende: dort klingt das Sample selbst aus).
    const wholeEnd = dir > 0 ? base + v.length >= sample.left[0].length : base - v.length < 0;
    const tail = wholeEnd ? 16 * step : DECLICK * sample.sampleRate * Math.max(1, step);
    const fadeInTotal = Math.round(0.001 * this.sampleRate);
    let q = v.q;
    for (let i = from; i < to; i++) {
      if (v.loop && q >= v.loopTo) { q -= v.loopTo - v.loopFrom; v.looped = true; }
      if (q >= v.length) { v.slot = -1; v.sample = null; return; }
      let g = 1;
      if (v.stopping) {
        v.fade -= fadeStep;
        if (v.fade <= 0) { v.slot = -1; v.sample = null; return; }
        g = v.fade;
      }
      if (v.fadeIn > 0) { g *= 1 - v.fadeIn / fadeInTotal; v.fadeIn--; }
      const pos = (base + dir * q) * scale;
      let l = readHermite(dl, pos);
      let r = dr ? readHermite(dr, pos) : l;
      if (v.loop) {
        const x = (q - (v.loopTo - cross)) / cross;
        if (x > 0) {
          l *= 1 - x; r *= 1 - x;
          if (!v.headFade) {
            const back = (base + dir * (q - (v.loopTo - v.loopFrom))) * scale;
            const bl = readHermite(dl, back);
            l += bl * x; r += (dr ? readHermite(dr, back) : bl) * x;
          }
        } else if (v.headFade && v.looped && q - v.loopFrom < cross) {
          const h = (q - v.loopFrom) / cross;
          l *= h; r *= h;
        }
      } else {
        const rest = v.length - q;
        if (rest < tail) g *= rest / tail;
      }
      outL[i] += l * g * v.gainL;
      outR[i] += r * g * v.gainR;
      q += step;
    }
    v.q = q;
  }
}
