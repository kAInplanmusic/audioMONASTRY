/**
 * Gemessene Korrektur je Lautsprecher (Pegel, Laufzeit, Polarität, TODO 5.5) vor
 * dem Ausgabegerät. Wirkt nie auf Main, Monitor oder den virtuellen Ausgang.
 * Jede Änderung (auch A/B) blendet, damit nichts knackt.
 */
import { CORRECTION_MAX_DELAY_MS, type SpeakerCorrection } from './deviceProfile';

const FADE_S = 0.02;

export class SpeakerCorrectionStage {
  private readonly ring: Float32Array[];
  private readonly size: number;
  private write = 0;
  private from: { gain: number; delay: number }[];
  private to: { gain: number; delay: number }[];
  private readonly fadeFrames: number;
  private fade: number;
  private next: (SpeakerCorrection | undefined)[] | null = null;
  constructor(channels: number, private readonly sampleRate: number, initial: readonly (SpeakerCorrection | undefined)[] = []) {
    this.size = Math.ceil(CORRECTION_MAX_DELAY_MS / 1000 * sampleRate) + 1;
    this.ring = Array.from({ length: channels }, () => new Float32Array(this.size));
    this.fadeFrames = Math.round(FADE_S * sampleRate);
    this.fade = this.fadeFrames;
    this.to = this.targets(initial); this.from = this.to;
  }
  private targets(list: readonly (SpeakerCorrection | undefined)[]) {
    return this.ring.map((_, c) => {
      const k = list[c];
      return k ? { gain: 10 ** (k.trimDb / 20) * k.polarity, delay: Math.min(this.size - 1, Math.max(0, Math.round(k.delayMs / 1000 * this.sampleRate))) }
        : { gain: 1, delay: 0 };
    });
  }
  /** Neue Werte (fehlend = keine Korrektur); greift nach dem laufenden Übergang. */
  set(list: readonly (SpeakerCorrection | undefined)[]): void { this.next = [...list]; }
  process(input: readonly Float32Array[], frames: number, out: readonly Float32Array[]): void {
    if (this.next && this.fade >= this.fadeFrames) {
      this.from = this.to; this.to = this.targets(this.next); this.next = null; this.fade = 0;
    }
    for (let c = 0; c < this.ring.length; c++) {
      const ring = this.ring[c], a = this.from[c], b = this.to[c], src = input[c], dst = out[c];
      let w = this.write, k = this.fade;
      for (let i = 0; i < frames; i++) {
        ring[w] = src[i];
        const y = ring[(w - b.delay + this.size) % this.size] * b.gain;
        if (k < this.fadeFrames) { const m = k++ / this.fadeFrames; dst[i] = y * m + ring[(w - a.delay + this.size) % this.size] * a.gain * (1 - m); } else dst[i] = y;
        if (++w === this.size) w = 0;
      }
    }
    this.write = (this.write + frames) % this.size;
    this.fade = Math.min(this.fadeFrames, this.fade + frames);
  }
}
