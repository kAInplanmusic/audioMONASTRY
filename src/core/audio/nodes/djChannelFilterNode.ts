/**
 * audioMONASTRY · DJ-Kanalfilter-Node (mixerMONK, V2-Kanalzug)
 * ============================================================
 * Ein Regler (-1..1): Mitte = Bypass, links Tiefpass, rechts Hochpass.
 * - Bypass reicht den Eingangspuffer unverändert durch (bitgleich, keine
 *   Phasenänderung, keine Latenz).
 * - Aktiv: Biquad 2. Ordnung (Direktform I) je Kanal, null Latenz.
 * - Keine Allokation im Render-Pfad: Zustand für bis zu MAX_CHANNELS Kanäle
 *   und Koeffizienten werden im Konstruktor angelegt; Koeffizienten werden
 *   nur bei geändertem Reglerwert bzw. Sample-Rate neu berechnet.
 */
import { BaseNode } from './basicNodes';
import type { IProcessingContext } from '../types';
import {
  createBiquadCoefficients,
  djFilterCoefficients,
  djFilterSetting,
  type DjFilterKind,
} from '../../dsp/djChannelFilter';

const MAX_CHANNELS = 8;

export class DjChannelFilterNode extends BaseNode {
  private value = 0;
  private kind: DjFilterKind = 'bypass';
  private frequency = 0;
  private dirty = true;
  private coeffRate = 0;
  private readonly coeffs = createBiquadCoefficients();
  /** x1, x2, y1, y2 je Kanal. */
  private readonly state = new Float64Array(MAX_CHANNELS * 4);

  constructor(id: string) {
    super(id, 'dj-channel-filter', 1, 1);
  }

  /** Reglerwert -1..1 (nicht endlich → Mitte/Bypass). */
  setValue(value: number): void {
    const v = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    if (v === this.value) return;
    this.value = v;
    const s = djFilterSetting(v);
    // Typwechsel (inkl. aus Bypass heraus): Zustand verwerfen, sonst würde ein
    // alter LP-Zustand in den HP laufen.
    if (s.kind !== this.kind) this.state.fill(0);
    this.kind = s.kind;
    this.frequency = s.frequency;
    this.dirty = true;
  }

  getValue(): number { return this.value; }
  getKind(): DjFilterKind { return this.kind; }
  isBypassed(): boolean { return this.kind === 'bypass'; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    if (this.kind === 'bypass') {
      this.outputs[0].buffer = input;
      return;
    }
    if (this.dirty || this.coeffRate !== ctx.sampleRate) {
      djFilterCoefficients(this.kind, this.frequency, ctx.sampleRate, this.coeffs);
      this.coeffRate = ctx.sampleRate;
      this.dirty = false;
    }
    const len = input[0]?.length ?? ctx.bufferSize;
    const channels = Math.min(input.length, MAX_CHANNELS);
    const out = this.ensureOutput(input.length, len);
    const { b0, b1, b2, a1, a2 } = this.coeffs;
    const st = this.state;
    for (let ch = 0; ch < channels; ch++) {
      const x = input[ch];
      const y = out[ch];
      const o = ch * 4;
      let x1 = st[o], x2 = st[o + 1], y1 = st[o + 2], y2 = st[o + 3];
      for (let i = 0; i < len; i++) {
        const xi = x[i];
        let yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        if (yi > -1e-20 && yi < 1e-20) yi = 0; // Denormale vermeiden
        x2 = x1; x1 = xi; y2 = y1; y1 = yi;
        y[i] = yi;
      }
      st[o] = x1; st[o + 1] = x2; st[o + 2] = y1; st[o + 3] = y2;
    }
    for (let ch = channels; ch < input.length; ch++) out[ch].set(input[ch]);
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.state.fill(0);
    this.outputs[0].buffer = null;
  }
}
