/**
 * audioMONASTRY · DJ-Kanal-EQ-Node (mixerMONK Hi/Mid/Low, V2-Kanalzug)
 * ====================================================================
 * Dünne Hülle um `DeskChannelEq` (`src/core/mixer/deskChannel.ts`), dieselbe
 * Rechnung wie der Backend-Main. Neutral (alle Bänder 0 dB) reicht den
 * Eingangspuffer unverändert durch (bitgleich, keine Latenz). Aktiv: Kopie in
 * den vorab angelegten Ausgangspuffer, Bearbeitung in-place, keine Allokation
 * im eingeschwungenen Render-Pfad.
 */
import { BaseNode } from './basicNodes';
import type { IProcessingContext } from '../types';
import { DeskChannelEq } from '../../mixer/deskChannel';

export class DeskChannelEqNode extends BaseNode {
  readonly eq = new DeskChannelEq();

  constructor(id: string) {
    super(id, 'desk-channel-eq', 1, 1);
  }

  /** Sollwerte in dB (−26…+6, 0 = neutral). */
  setGains(low: number, mid: number, high: number): void {
    this.eq.setGains(low, mid, high);
  }

  isBypassed(): boolean { return this.eq.isBypassed(); }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    if (this.eq.isBypassed()) { this.outputs[0].buffer = input; return; }
    this.eq.setSampleRate(ctx.sampleRate);
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(input.length, len);
    for (let ch = 0; ch < input.length; ch++) out[ch].set(input[ch].subarray(0, len));
    this.eq.process(out, out.length, len);
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.eq.reset();
    this.outputs[0].buffer = null;
  }
}
