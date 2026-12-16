/**
 * audioMONASTRY · DJ-Kanalfilter-Node (mixerMONK, V2-Kanalzug)
 * ============================================================
 * Ein Regler (-1..1): Mitte = Bypass, links Tiefpass, rechts Hochpass.
 * - Bypass reicht den Eingangspuffer unverändert durch (bitgleich, keine
 *   Phasenänderung, keine Latenz).
 * - Aktiv: TODO 3.5 Parität – dieselbe Rechnung wie Backend-Main
 *   (`SmoothedSwitchFilter`, `src/core/dsp/smoothedSwitchFilter.ts`: TDF-II-Biquad,
 *   log. Frequenzglättung, 5-ms-Wet-Rampe bei Ein/Aus/Typwechsel), null Latenz.
 * - Keine Allokation pro Block: der Filter wird einmal je Sample-Rate angelegt,
 *   Ausgangspuffer nur bei geänderter Blockgröße.
 * - Mehr als zwei Kanäle: Kanäle ab 3 werden unverändert durchgereicht (Kanalzug ist stereo).
 */
import { BaseNode } from './basicNodes';
import type { IProcessingContext } from '../types';
import { djFilterSetting, type DjFilterKind } from '../../dsp/djChannelFilter';
import { SmoothedSwitchFilter } from '../../dsp/smoothedSwitchFilter';

export class DjChannelFilterNode extends BaseNode {
  private value = 0;
  private kind: DjFilterKind = 'bypass';
  private frequency = 0;
  private filter: SmoothedSwitchFilter | null = null;
  private filterRate = 0;
  /** Zweiter Kanal für Mono-Eingang (Ergebnis wird verworfen). */
  private monoScratch: Float32Array | null = null;

  constructor(id: string) {
    super(id, 'dj-channel-filter', 1, 1);
  }

  /** Reglerwert -1..1 (nicht endlich → Mitte/Bypass). */
  setValue(value: number): void {
    const v = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    if (v === this.value) return;
    this.value = v;
    const s = djFilterSetting(v);
    this.kind = s.kind;
    this.frequency = s.frequency;
  }

  getValue(): number { return this.value; }
  getKind(): DjFilterKind { return this.kind; }
  /** Bitgleicher Bypass (Regler in der Mitte und Ausblend-Rampe beendet). */
  isBypassed(): boolean { return this.kind === 'bypass' && !this.filter?.engaged; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    if (this.isBypassed() || input.length === 0) {
      this.outputs[0].buffer = input;
      return;
    }
    if (!this.filter || this.filterRate !== ctx.sampleRate) {
      this.filter = new SmoothedSwitchFilter(ctx.sampleRate);
      this.filterRate = ctx.sampleRate;
    }
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(input.length, len);
    for (let ch = 0; ch < input.length; ch++) out[ch].set(input[ch].subarray(0, len));
    let right = out[1];
    if (!right) {
      if (!this.monoScratch || this.monoScratch.length !== len) this.monoScratch = new Float32Array(len);
      right = this.monoScratch;
    }
    this.filter.process(out[0], right, len, this.kind, this.frequency);
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.filter?.reset();
    this.outputs[0].buffer = null;
  }
}
