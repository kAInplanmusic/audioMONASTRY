/**
 * audioMONASTRY · Monitor-Hüllen für Backend-Main-Stufen (TODO 3.5 (a)/(b), AGENTS.md #8)
 * ======================================================================================
 * - `SourceDspNode`: dspMONK je Quelle im Kanalzug (vor dem DJ-Kanal-EQ), Rechnung
 *   `SourceDspStage` aus `src/core/dsp/sourceDsp.ts` – dieselbe wie Backend-Main.
 * - `MacroFilterNode`: Makro 1 (Tief-/Hochpass) auf der Summe, Rechnung
 *   `SmoothedSwitchFilter` + `filterMacro` – dieselbe wie Backend-Main.
 * - `MasterToneNode`: masterMONK Input/Low Cut/Tilt, Rechnung `MasterToneStage` – dieselbe wie Backend-Main.
 * - `MasterSuiteNode`: Mastering-Kette von dspMONK bzw. masterMONK, Rechnung `MasterSuiteStage`.
 * Ruhezustand = Eingangspuffer bitgleich durchgereicht (keine Latenz, keine Kopie).
 * Keine Allokation im eingeschwungenen Render-Pfad (Anlage im ersten Block bzw. bei neuer Sample-Rate).
 */
import { BaseNode } from './basicNodes';
import type { IProcessingContext } from '../types';
import { SourceDspStage } from '../../dsp/sourceDsp';
import { SmoothedSwitchFilter } from '../../dsp/smoothedSwitchFilter';
import { filterMacro } from '../../mixer/macroCurves';
import { MASTER_TONE_NEUTRAL, MasterToneStage, type MasterToneSettings } from '../../dsp/masterTone';
import { MasterSuiteStage } from '../../dsp/masterSuite';
import type { DjFilterKind } from '../../dsp/djChannelFilter';

export class SourceDspNode extends BaseNode {
  private stage: SourceDspStage | null = null;
  private stageRate = 0;
  private target: 0 | 1 = 0;
  private dspParams: Record<string, unknown> | undefined;

  constructor(id: string, private readonly sourceId: string) {
    super(id, 'source-dsp', 1, 1);
  }

  /** Session-Stand: wirkt dspMONK auf diese Quelle, mit welchen `backendMain`-Parametern. */
  setDsp(on: boolean, parameters: Record<string, unknown> | undefined): void {
    this.target = on ? 1 : 0;
    if (parameters) this.dspParams = parameters;
  }

  /** Aktiv/Epoche gewechselt: frischer Filterzustand wie im Backend-Main. */
  renew(): void { this.stage?.renew(); }

  get latencySamples(): number { return this.stage?.latencySamples ?? 0; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    if (!this.stage || this.stageRate !== ctx.sampleRate) {
      // Erster Block (bzw. neue Rate): Stufe anlegen wie das Backend beim ersten Quellblock.
      this.stage = new SourceDspStage(`monitor-${this.sourceId}`, ctx.sampleRate);
      this.stageRate = ctx.sampleRate;
    }
    const len = input[0]?.length ?? ctx.bufferSize;
    this.outputs[0].buffer = this.stage.process(input, len, this.target, this.dspParams, ctx.currentTime);
  }

  reset(): void {
    this.stage = null;
    this.stageRate = 0;
    this.outputs[0].buffer = null;
  }
}

export class MacroFilterNode extends BaseNode {
  private filter: SmoothedSwitchFilter | null = null;
  private filterRate = 0;
  private kind: DjFilterKind = 'bypass';
  private frequency = 0;

  constructor(id: string) {
    super(id, 'macro-filter', 1, 1);
  }

  /** Makro 1 (−1..1) wie `desk.macros.flt`; Totzone = Bypass. */
  setValue(value: number): void {
    const m = filterMacro(value);
    this.kind = m.kind;
    this.frequency = m.kind === 'bypass' ? 0 : m.cutoffHz;
  }

  getKind(): DjFilterKind { return this.kind; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    const idle = this.kind === 'bypass' && !this.filter?.engaged;
    if (idle || input.length < 2) { this.outputs[0].buffer = input; return; }
    if (!this.filter || this.filterRate !== ctx.sampleRate) {
      this.filter = new SmoothedSwitchFilter(ctx.sampleRate);
      this.filterRate = ctx.sampleRate;
    }
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(input.length, len);
    for (let ch = 0; ch < input.length; ch++) out[ch].set(input[ch].subarray(0, len));
    this.filter.process(out[0], out[1], len, this.kind, this.frequency);
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.filter?.reset();
    this.outputs[0].buffer = null;
  }
}

export class MasterToneNode extends BaseNode {
  private readonly stage: MasterToneStage;
  private settings: Readonly<MasterToneSettings> = MASTER_TONE_NEUTRAL;

  constructor(id: string, sampleRate: number) {
    super(id, 'master-tone', 1, 1);
    this.stage = new MasterToneStage(sampleRate);
  }

  setSettings(settings: Readonly<MasterToneSettings>): void { this.settings = settings; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    if (this.stage.idle(this.settings)) { this.outputs[0].buffer = input; return; }
    this.stage.setSampleRate(ctx.sampleRate);
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(input.length, len);
    for (let ch = 0; ch < input.length; ch++) out[ch].set(input[ch].subarray(0, len));
    this.stage.process(out, len, this.settings);
    this.outputs[0].buffer = out;
  }

  reset(): void { this.stage.reset(); this.outputs[0].buffer = null; }
}

export class MasterSuiteNode extends BaseNode {
  private readonly stage: MasterSuiteStage;

  constructor(id: string, sampleRate: number, maxFilters?: number) {
    super(id, 'master-suite', 1, 1);
    this.stage = new MasterSuiteStage(sampleRate, 2, maxFilters);
  }

  /** Session-Stand `suite` (nur bei neuer Nachricht; nicht je Block). */
  configure(active: boolean, suite: unknown): void { this.stage.configure(active, suite); }
  get latencySamples(): number { return this.stage.latencySamples; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    if (!input) { this.outputs[0].buffer = null; return; }
    if (this.stage.idle()) { this.outputs[0].buffer = input; return; }
    this.stage.setSampleRate(ctx.sampleRate);
    const len = input[0]?.length ?? ctx.bufferSize;
    const out = this.ensureOutput(input.length, len);
    for (let ch = 0; ch < input.length; ch++) out[ch].set(input[ch].subarray(0, len));
    this.stage.process(out, len);
    this.outputs[0].buffer = out;
  }

  reset(): void { this.stage.reset(); this.outputs[0].buffer = null; }
}
