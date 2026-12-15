/**
 * audioMONASTRY · FX-Send/Return (TODO 2.1 „Send je Kanal – lokaler Monitor")
 * ===========================================================================
 * Dieselbe Send/Return-Struktur wie der Backend-Main (`server/backendMainProcessors.ts`):
 *
 *   Kanal post-fader/post-pan ─(× send[i], 5-ms-Rampe)─→ FX-Bus → EffectNode
 *   Return = (F(Bus) − Bus) × effectWet (5-ms-Rampe)  → wird zur Main-Summe addiert
 *
 *   send[i] = min(1, sourceSend[i] + deskSend[i] · fxMacroWet(Makro 2))
 *   (`sourceSend` = Backend-`sendEffect` je Quelle aus mixerMONK `backendMain.sources`)
 *
 * Keine Zusatzlatenz (der Return wird im selben Block addiert). Ist der Effekt aus
 * und ausgerampt, liefert der Knoten KEINEN Puffer (`null`): die Summe bleibt
 * bitgleich zum Zustand ohne Send. Alle Puffer sind vorab angelegt bzw. werden nur
 * bei geänderter Blocklänge neu angelegt; `process()` allokiert sonst nichts.
 */
import { AudioPort } from '../AudioGraph';
import { BaseNode } from './basicNodes';
import { EffectNode } from './processingNodes';
import { fxMacroWet } from '../../mixer/macroCurves';
import type { IProcessingContext } from '../types';

/** effectMONK-Parameter des Send-Effekts: Name, Rückfall, min, max (gleich im Backend-Main). */
export const EFFECT_SEND_PARAMS = [
  ['wet', 0, 0, 1], ['feedback', 0.6, 0, 0.9], ['rate', 0.5, 0.05, 10],
  ['depth', 0.5, 0, 1], ['bits', 8, 2, 16], ['sampleReduction', 1, 1, 64],
] as const;
export type EffectSendParamName = typeof EFFECT_SEND_PARAMS[number][0];

/** Rampe wie `BackendMainProcessors.ramp`: linear über 5 ms zum neuen Ziel. */
export const SEND_RAMP_SECONDS = 0.005;

const clampNum = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;

export class SendRamp {
  value = 0;
  target = 0;
  remaining = 0;
  /** Wie im Backend: der erste Zielwert gilt sofort (keine Rampe beim Anlegen). */
  private started = false;
  set(target: number, sampleRate: number): void {
    if (!this.started) { this.started = true; this.value = target; this.target = target; return; }
    if (this.target === target) return;
    this.target = target;
    this.remaining = Math.max(1, Math.round(sampleRate * SEND_RAMP_SECONDS));
  }
  next(): number {
    if (this.remaining > 0) { this.value += (this.target - this.value) / this.remaining; this.remaining--; }
    return this.value;
  }
  get idle(): boolean { return this.remaining === 0 && this.value === 0 && this.target === 0; }
  reset(): void { this.value = 0; this.target = 0; this.remaining = 0; this.started = false; }
}

export class FxSendReturnNode extends BaseNode {
  readonly effect: EffectNode;
  private readonly deskSends: Float64Array;
  private readonly sourceSends: Float64Array;
  private readonly sendRamps: SendRamp[];
  private readonly wetRamp = new SendRamp();
  private macro = 0;
  private effectActive = false;
  private readonly params = new Float64Array(EFFECT_SEND_PARAMS.length);
  private readonly busPort: AudioPort;
  private bus: Float32Array[] = [new Float32Array(0), new Float32Array(0)];

  constructor(id: string, channels: number) {
    super(id, 'fx-send-return', channels, 1);
    this.deskSends = new Float64Array(channels);
    this.sourceSends = new Float64Array(channels);
    this.sendRamps = Array.from({ length: channels }, () => new SendRamp());
    this.effect = new EffectNode(`${id}:effect`);
    this.busPort = new AudioPort(this.effect, 'output', `${id}:bus`);
    this.effect.inputs[0].connections[0] = this.busPort;
    EFFECT_SEND_PARAMS.forEach(([, fallback], i) => { this.params[i] = fallback; });
  }

  /** Pult-Send eines Kanals (0..1, mixerMONK `c.send`). */
  setDeskSend(index: number, value: number): void {
    if (index < 0 || index >= this.deskSends.length) return;
    this.deskSends[index] = clampNum(value, 0, 0, 1);
  }

  /** Makro 2 (roh 0..1, wird wie im Backend über `fxMacroWet` abgebildet). */
  setMacro(value: number): void {
    this.macro = fxMacroWet(value);
  }

  /** effectMONK: aktiv + Parameter (gleiche Klemmung/Rückfälle wie Backend-Main). */
  setEffect(active: boolean, params: Partial<Record<EffectSendParamName, unknown>>, sourceSends?: ArrayLike<unknown>): void {
    this.effectActive = active === true;
    if (sourceSends) for (let i = 0; i < this.sourceSends.length; i++) this.sourceSends[i] = clampNum(sourceSends[i], 0, 0, 1);
    EFFECT_SEND_PARAMS.forEach(([name, fallback, min, max], i) => {
      this.params[i] = clampNum(params[name], fallback, min, max);
    });
  }

  /** Aktueller Send-Pegel eines Kanals (Ziel, ohne Rampe). */
  sendLevel(index: number): number {
    return Math.min(1, (this.sourceSends[index] ?? 0) + (this.deskSends[index] ?? 0) * this.macro);
  }

  process(ctx: IProcessingContext): void {
    const len = ctx.bufferSize;
    const sr = ctx.sampleRate;
    this.wetRamp.set(this.effectActive ? 1 : 0, sr);
    for (let c = 0; c < this.sendRamps.length; c++) this.sendRamps[c].set(this.sendLevel(c), sr);
    // Effekt aus und ausgerampt: kein Return (Summe bitgleich). Sends laufen trotzdem
    // weiter, damit ihre Rampen beim Einschalten am richtigen Wert stehen.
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
    const e = this.effect, p = this.params;
    e.wet.setValue(p[0]); e.feedback.setValue(p[1]); e.rate.setValue(p[2]);
    e.depth.setValue(p[3]); e.bits.setValue(p[4]); e.sampleReduction.setValue(p[5]);
    this.busPort.buffer = this.bus;
    this.effect.process(ctx);
    const fx = this.effect.outputs[0].buffer;
    const out = this.ensureOutput(2, len);
    for (let i = 0; i < len; i++) {
      const w = this.wetRamp.next();
      out[0][i] = fx ? (fx[0][i] - busL[i]) * w : 0;
      out[1][i] = fx ? ((fx[1] ?? fx[0])[i] - busR[i]) * w : 0;
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.deskSends.fill(0);
    this.sourceSends.fill(0);
    for (const r of this.sendRamps) r.reset();
    this.wetRamp.reset();
    this.macro = 0;
    this.effectActive = false;
    EFFECT_SEND_PARAMS.forEach(([, fallback], i) => { this.params[i] = fallback; });
    this.effect.reset();
  }
}
