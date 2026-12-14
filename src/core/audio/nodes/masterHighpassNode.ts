/**
 * audioMONASTRY · Master-Hochpass (Makro 1, lokaler V2-Monitor)
 * =============================================================
 * Hochpass 2. Ordnung (RBJ, Q = 0,707, `shared/eqMath`) im Master-Weg des
 * V2-Monitorgraphen direkt nach dem Master-DSP-Tiefpass.
 * - Ziel ≤ 20 Hz und geglittene Frequenz am Boden: Bypass, Eingangspuffer wird
 *   unverändert durchgereicht (bitgleich, keine Latenz).
 * - Frequenzwechsel werden logarithmisch geglättet (One-Pole, ~20 ms) und die
 *   Koeffizienten alle 16 Samples nachgeführt: kein Zipper, kein Klick.
 * - Zustand und Koeffizienten sind vorab angelegt; keine Allokation in process().
 */
import { BaseNode } from './basicNodes';
import type { IProcessingContext } from '../types';
import { writeBiquadCoefficients } from '../../../../shared/eqMath';

export const MASTER_HP_OFF_HZ = 20;
const MAX_CHANNELS = 8;
const COEFF_STEP = 16;
const SMOOTH_SECONDS = 0.02;
const Q = Math.SQRT1_2;

export class MasterHighpassNode extends BaseNode {
  private target = MASTER_HP_OFF_HZ;
  private current = MASTER_HP_OFF_HZ;
  private readonly coeffs = new Float64Array(5);
  /** x1, x2, y1, y2 je Kanal. */
  private readonly state = new Float64Array(MAX_CHANNELS * 4);

  constructor(id: string) {
    super(id, 'master-highpass', 1, 1);
  }

  /** Grenzfrequenz in Hz; ≤ 20 Hz oder nicht endlich = aus. */
  setFrequency(hz: number): void {
    this.target = Number.isFinite(hz) ? Math.max(MASTER_HP_OFF_HZ, Math.min(20000, hz)) : MASTER_HP_OFF_HZ;
  }

  getFrequency(): number { return this.target; }
  isBypassed(): boolean { return this.target <= MASTER_HP_OFF_HZ && this.current <= MASTER_HP_OFF_HZ; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    if (this.isBypassed()) {
      this.state.fill(0);
      this.outputs[0].buffer = input;
      return;
    }
    const sr = ctx.sampleRate;
    const len = input[0]?.length ?? ctx.bufferSize;
    const channels = Math.min(input.length, MAX_CHANNELS);
    const out = this.ensureOutput(input.length, len);
    const maxHz = sr * 0.45;
    // One-Pole im Log-Bereich, Koeffizient pro COEFF_STEP Samples.
    const alpha = 1 - Math.exp(-COEFF_STEP / (SMOOTH_SECONDS * sr));
    const logTarget = Math.log(Math.min(this.target, maxHz));
    const st = this.state;
    const co = this.coeffs;
    let cur = Math.min(this.current, maxHz);
    for (let start = 0; start < len; start += COEFF_STEP) {
      let lc = Math.log(cur);
      lc += (logTarget - lc) * alpha;
      cur = Math.exp(lc);
      if (Math.abs(cur - this.target) < 0.01) cur = Math.min(this.target, maxHz);
      writeBiquadCoefficients('highpass', cur, 0, Q, sr, co);
      const b0 = co[0], b1 = co[1], b2 = co[2], a1 = co[3], a2 = co[4];
      const end = Math.min(len, start + COEFF_STEP);
      for (let ch = 0; ch < channels; ch++) {
        const x = input[ch];
        const y = out[ch];
        const o = ch * 4;
        let x1 = st[o], x2 = st[o + 1], y1 = st[o + 2], y2 = st[o + 3];
        for (let i = start; i < end; i++) {
          const xi = x[i];
          let yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
          if (yi > -1e-20 && yi < 1e-20) yi = 0;
          x2 = x1; x1 = xi; y2 = y1; y1 = yi;
          y[i] = yi;
        }
        st[o] = x1; st[o + 1] = x2; st[o + 2] = y1; st[o + 3] = y2;
      }
    }
    for (let ch = channels; ch < input.length; ch++) out[ch].set(input[ch]);
    this.current = cur;
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.state.fill(0);
    this.target = MASTER_HP_OFF_HZ;
    this.current = MASTER_HP_OFF_HZ;
    this.outputs[0].buffer = null;
  }
}
