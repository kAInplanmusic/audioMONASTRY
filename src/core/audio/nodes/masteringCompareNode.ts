/**
 * masterMONK · pegelgleicher A/B im lokalen Monitor (TODO J6)
 * ===========================================================
 * Liegt zwischen MasteringNode und dem lokalen MAIN-Abhörpegel. Eingang 0 =
 * gemastertes Signal (B), Eingang 1 = Signal vor dem MasteringNode (A, Bypass).
 * A wird um den Lookahead des MasteringNode verzögert, damit der Wechsel
 * zeitgleich bleibt (keine zusätzliche Latenz, kein Zeitsprung). Ein
 * Vergleichs-Pegel gleicht A an B an. `render().main` / `renderMain()` lesen
 * weiterhin den MasteringNode-Ausgang: dieser Knoten wirkt nie auf Main,
 * Backend oder Session-Settings.
 *
 * Ohne Vergleich (B, 0 dB) ist der Ausgang eine bitgleiche Kopie von Eingang 0.
 * Allokation nur im Konstruktor (Ringe mit fester Kapazität).
 */
import { BaseNode } from './basicNodes';
import type { IProcessingContext } from '../types';

/** Grenze des Vergleichs-Pegels (dB). */
export const MASTER_COMPARE_MAX_DB = 12;
const RING_CHANNELS = 2;

export class MasteringCompareNode extends BaseNode {
  private readonly rings: Float32Array[];
  private readonly capacity: number;
  private writePos = 0;
  private delayFrames = 0;
  private bypass = false;
  private gain = 1;

  constructor(id: string, capacityFrames: number) {
    super(id, 'mastering-compare', 2, 1);
    this.capacity = Math.max(1, Math.floor(capacityFrames) + 1);
    this.rings = Array.from({ length: RING_CHANNELS }, () => new Float32Array(this.capacity));
  }

  /** Verzögerung des A-Wegs (= Lookahead des MasteringNode), bis zur Kapazität. */
  setDelayFrames(frames: number): void {
    const f = Math.max(0, Math.floor(Number.isFinite(frames) ? frames : 0));
    this.delayFrames = Math.min(f, this.capacity - 1);
  }

  /** A (bypass=true) oder B, plus Vergleichs-Pegel in dB (±12). */
  setCompare(bypass: boolean, gainDb: number): void {
    const db = Number.isFinite(gainDb) ? Math.max(-MASTER_COMPARE_MAX_DB, Math.min(MASTER_COMPARE_MAX_DB, gainDb)) : 0;
    this.bypass = bypass === true;
    this.gain = db !== 0 ? Math.pow(10, db / 20) : 1;
  }

  get compareState(): { bypass: boolean; gain: number } {
    return { bypass: this.bypass, gain: this.gain };
  }

  process(ctx: IProcessingContext): void {
    const block = this.prepareProcess(ctx);
    if (!block) return;
    const { out, len } = block;
    const dry = this.inputs[1]?.connections[0]?.buffer ?? null;
    const cap = this.capacity;
    const start = this.writePos;
    // Ring immer füllen, damit ein Wechsel auf A sofort den richtigen Verlauf hat.
    for (let ch = 0; ch < RING_CHANNELS; ch++) {
      const ring = this.rings[ch];
      const src = dry ? (dry[ch] ?? dry[0]) : null;
      let w = start;
      for (let i = 0; i < len; i++) {
        ring[w] = src ? src[i] : 0;
        w = w + 1 === cap ? 0 : w + 1;
      }
    }
    if (this.bypass) {
      const d = this.delayFrames;
      for (let ch = 0; ch < out.length && ch < RING_CHANNELS; ch++) {
        const ring = this.rings[ch];
        const o = out[ch];
        let r = start - d;
        if (r < 0) r += cap;
        for (let i = 0; i < len; i++) {
          o[i] = ring[r];
          r = r + 1 === cap ? 0 : r + 1;
        }
      }
    }
    this.writePos = (start + len) % cap;
    const g = this.gain;
    if (g !== 1) {
      for (let ch = 0; ch < out.length; ch++) {
        const o = out[ch];
        for (let i = 0; i < len; i++) o[i] *= g;
      }
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    for (const r of this.rings) r.fill(0);
    this.writePos = 0;
    this.outputs[0].buffer = null;
  }
}
