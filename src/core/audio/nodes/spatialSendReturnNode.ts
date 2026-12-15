/**
 * audioMONASTRY · Spatial-Send/Return im Monitor (TODO 3.5 Lücke 5)
 * ================================================================
 * Bildet den Spatial-Return des Backend-Main (`server/backendMainProcessors.ts`) exakt nach:
 *
 *   Kanal post-fader/post-pan ─(× sendSpatial[i], 5-ms-Rampe)─→ Spatial-Bus
 *   mid = (L+R)/2, side = (L−R)·width/2
 *   outL = (mid+side)·(pan>0 ? 1−pan : 1), outR = (mid−side)·(pan<0 ? 1+pan : 1)
 *   Return = (out − Bus) × spatialWet (5-ms-Rampe) → zur Main-Summe addiert
 *
 * `sendSpatial` = mixerMONK `backendMain.sources[id].sendSpatial`, pan/width = spatialMONK
 * `backendMain`, aktiv wie `mainProcessorActive('spatial', …)`. Keine Zusatzlatenz. Aus und
 * ausgerampt → kein Puffer (`null`), die Summe bleibt bitgleich. `process()` allokiert nur bei
 * geänderter Blocklänge. Dies ist die Stereo-Matrix des Backend-Main; der räumliche
 * Mehrkanal-Monitor von spatialMONK (`src/core/spatial/*`) bleibt davon unberührt.
 */
import { BaseNode } from './basicNodes';
import { SendRamp } from './fxSendReturnNode';
import type { IProcessingContext } from '../types';

const clampNum = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;

export class SpatialSendReturnNode extends BaseNode {
  private readonly sends: Float64Array;
  private readonly sendRamps: SendRamp[];
  private readonly wetRamp = new SendRamp();
  private readonly panRamp = new SendRamp();
  private readonly widthRamp = new SendRamp();
  private active = false;
  private pan = 0;
  private width = 1;
  private bus: Float32Array[] = [new Float32Array(0), new Float32Array(0)];

  constructor(id: string, channels: number) {
    super(id, 'spatial-send-return', channels, 1);
    this.sends = new Float64Array(channels);
    this.sendRamps = Array.from({ length: channels }, () => new SendRamp());
  }

  /** spatialMONK aktiv + pan/width (Klemmung/Rückfälle wie Backend-Main) + Sends je Kanal. */
  setSpatial(active: boolean, params: { pan?: unknown; width?: unknown }, sourceSends?: ArrayLike<unknown>): void {
    this.active = active === true;
    this.pan = clampNum(params.pan, 0, -1, 1);
    this.width = clampNum(params.width, 1, 0, 2);
    if (sourceSends) for (let i = 0; i < this.sends.length; i++) this.sends[i] = clampNum(sourceSends[i], 0, 0, 1);
  }

  sendLevel(index: number): number { return this.sends[index] ?? 0; }

  process(ctx: IProcessingContext): void {
    const len = ctx.bufferSize;
    const sr = ctx.sampleRate;
    this.wetRamp.set(this.active ? 1 : 0, sr);
    for (let c = 0; c < this.sendRamps.length; c++) this.sendRamps[c].set(this.sends[c], sr);
    if (this.wetRamp.idle) {
      for (const r of this.sendRamps) for (let i = 0; i < len; i++) r.next();
      this.outputs[0].buffer = null;
      return;
    }
    if (this.bus[0].length !== len) this.bus = [new Float32Array(len), new Float32Array(len)];
    const busL = this.bus[0], busR = this.bus[1];
    busL.fill(0); busR.fill(0);
    for (let c = 0; c < this.inputs.length; c++) {
      const src = this.inputs[c].connections[0]?.buffer;
      const r = this.sendRamps[c];
      const left = src?.[0];
      if (!src || !left) { for (let i = 0; i < len; i++) r.next(); continue; }
      const right = src[1] ?? left;
      for (let i = 0; i < len; i++) {
        const s = r.next();
        busL[i] += left[i] * s;
        busR[i] += right[i] * s;
      }
    }
    this.panRamp.set(this.pan, sr);
    this.widthRamp.set(this.width, sr);
    const out = this.ensureOutput(2, len);
    for (let i = 0; i < len; i++) {
      const pan = this.panRamp.next(), width = this.widthRamp.next(), w = this.wetRamp.next();
      const l = busL[i], r = busR[i], mid = (l + r) / 2, side = (l - r) * width / 2;
      const outL = (mid + side) * (pan > 0 ? 1 - pan : 1), outR = (mid - side) * (pan < 0 ? 1 + pan : 1);
      out[0][i] = (outL - l) * w;
      out[1][i] = (outR - r) * w;
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.sends.fill(0);
    for (const r of this.sendRamps) r.reset();
    this.wetRamp.reset(); this.panRamp.reset(); this.widthRamp.reset();
    this.active = false;
    this.outputs[0].buffer = null;
  }
}
