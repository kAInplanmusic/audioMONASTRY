/**
 * audioMONASTRY · dspMONK je Quelle (TODO 3.5 (a), AGENTS.md #15 „Stimmen-Monitoring")
 * ===================================================================================
 * EINE Rechnung für den Backend-Main (`server/backendMainProcessors.ts`) und den lokalen
 * Monitor (`SourceDspNode` im `V2MonitorGraph`): `DspFilterNode` (Tiefpass + Sättiger) mit
 * 5-ms-Cutoff-Gleiten, Parameter wie die Session-Settings `dsp.backendMain`, Ziel je Quelle
 * über `targets` (leer = alle Quellen) und eine lineare 5-ms-Wet-Rampe beim Ein-/Ausschalten.
 * Dahinter Kompressor und Limiter (`SourceDynamics`, ohne Latenz).
 * Position in beiden Ketten: Quelle → dspMONK → DJ-Kanal-EQ → Kanalfilter → Fader/Pan → Summe.
 *
 * Keine Allokation im eingeschwungenen Block (Puffer nur bei geänderter Blocklänge);
 * ein Wechsel von Aktiv/Epoche legt den zustandsbehafteten Knoten neu an (wie bisher im Backend).
 */
import { AudioPort } from '../audio/AudioGraph';
import { DspFilterNode } from '../audio/nodes/processingNodes';
import type { IProcessingContext } from '../audio/types';
import { SourceDynamics } from './sourceDynamics';

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const num = (v: unknown, fallback: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;

/** Rampendauer der Wet-Umschaltung und des Cutoff-Gleitens (5 ms). */
const SOURCE_DSP_RAMP_SEC = 0.005;

/** Wirkt dspMONK auf diese Quelle? Ohne/leere `targets` = alle Quellen. */
export function sourceDspTargeted(parameters: unknown, sourceId: string): boolean {
  const t = rec(parameters).targets;
  return !Array.isArray(t) || t.length === 0 || t.includes(sourceId);
}

export class SourceDspStage {
  private node: DspFilterNode;
  private readonly dynamics: SourceDynamics;
  private readonly port: AudioPort;
  private ctx: IProcessingContext;
  private wetValue = Number.NaN;
  private wetTarget = Number.NaN;
  private wetRemaining = 0;
  private wet = new Float32Array(0);

  constructor(private readonly id: string, private readonly sampleRate: number) {
    this.node = this.makeNode();
    this.dynamics = new SourceDynamics(sampleRate);
    this.port = new AudioPort(this.node, 'output', 'source-dsp-input');
    this.ctx = { sampleRate, bufferSize: 0, currentTime: 0, quantum: 0 };
  }

  private makeNode(): DspFilterNode {
    const node = new DspFilterNode(`dsp-${this.id}`);
    node.cutoffGlideSamples = Math.max(1, Math.round(this.sampleRate * SOURCE_DSP_RAMP_SEC));
    return node;
  }

  /** Aktiv/Epoche hat gewechselt: frischer Filterzustand (Rampe bleibt). */
  renew(): void { this.node = this.makeNode(); this.dynamics.reset(); }

  /** Zusatzlatenz des Sättiger-Oversamplings (0 ohne Drive oder bei Faktor 1). */
  get latencySamples(): number { return this.node.latencySamples; }

  /**
   * `channels` (Länge ≥ n) bearbeiten. `target` 1 = dspMONK wirkt auf diese Quelle,
   * 0 = nicht; `parameters` = `dsp.backendMain` (fehlt → keine Bearbeitung). Liefert
   * entweder `channels` unverändert oder den Ausgangspuffer des Knotens.
   */
  process(channels: Float32Array[], n: number, target: 0 | 1, parameters: Record<string, unknown> | undefined, timeSec: number): Float32Array[] {
    if (this.wet.length !== n) this.wet = new Float32Array(n);
    const wet = this.wet;
    if (Number.isNaN(this.wetValue)) { this.wetValue = target; this.wetTarget = target; this.wetRemaining = 0; }
    if (this.wetTarget !== target) { this.wetTarget = target; this.wetRemaining = Math.max(1, Math.round(this.sampleRate * SOURCE_DSP_RAMP_SEC)); }
    let any = false;
    for (let i = 0; i < n; i++) {
      if (this.wetRemaining > 0) { this.wetValue += (this.wetTarget - this.wetValue) / this.wetRemaining; this.wetRemaining--; }
      wet[i] = this.wetValue;
      if (wet[i] > 0) any = true;
    }
    if (!parameters || !any) return channels;
    const p = parameters, node = this.node;
    node.cutoff.setValue(num(p.cutoff, 1000, 20, 20000));
    node.resonance.setValue(num(p.resonance, 0.5, 0.1, 1));
    node.depth.setValue(num(p.depth, 0, 0, 1));
    node.drive.setValue(num(p.drive, 0, 0, 1));
    const requested = num(p.oversampling, 1, 1, 4);
    const oversampling = requested >= 4 ? 4 : requested >= 2 ? 2 : 1;
    if (node.oversamplingFactor !== oversampling) node.setOversampling(oversampling);
    if (this.ctx.bufferSize !== n) this.ctx = { sampleRate: this.sampleRate, bufferSize: n, currentTime: 0, quantum: n };
    this.ctx.currentTime = timeSec;
    this.port.buffer = channels;
    node.inputs[0].connections[0] = this.port;
    node.process(this.ctx);
    const out = node.outputs[0].buffer as Float32Array[];
    // `out` gehört dem Knoten (nie der Eingangspuffer), darf also in place bearbeitet werden.
    this.dynamics.process(out, n, p);
    for (let ch = 0; ch < channels.length; ch++) {
      const src = channels[ch], dst = out[ch];
      for (let i = 0; i < n; i++) dst[i] = src[i] + (dst[i] - src[i]) * wet[i];
    }
    return out;
  }
}
