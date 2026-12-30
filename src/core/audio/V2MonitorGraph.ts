/**
 * audioMONASTRY · V2MonitorGraph (Phase 4 – Cue/Main/Monitor als V2-Graph)
 * =========================================================================
 * Backend-unabhängiger Mischgraph mit allen 10 V2-Kanälen und dem lokalen
 * Abhörweg aus dem V1-Monitor-System:
 *
 *   Source → DJ-Filter ─┬→ CueGain(track) → CueBus (pre-fader, PFL)
 *                       └→ Gain(dB) → StereoPan (linear wie Backend) → MainBus
 *
 *   DJ-Filter: Mitte = Bypass (Puffer bitgleich durchgereicht), sonst Biquad
 *   ohne Latenz; wie am DJ-Pult vor Fader und Cue-Abgriff.
 *
 *   Pan ─(× deskSend·Makro 2)→ FX-Send-Bus → EffectNode → Return (F(Bus)−Bus) → MainBus
 *   (TODO 2.1: dieselbe Send/Return-Struktur wie der Backend-Main; Cue ohne Send.)
 *
 *   MainBus → Master-Kette (… → EQ → Backend-Limiter, 5 ms Lookahead) → A/B → MainMonitorGain ─┐
 *   CueBus  → CuePdc (gleiche 5 ms)                       → CueMonitorGain  ─┴→ MonitorBus
 *
 * RT-AUDIT-P0-004: Der Mastering-Limiter verzögert MAIN um seinen echten
 * Lookahead. Der Cue-Weg wird vor dem Monitor-Mischer um genau denselben
 * Betrag verzögert (PDC), damit Cue und MAIN im MIX/MON phasengleich bleiben
 * (wie der V1-Monitorpfad mit `cuePdcDelay`).
 *
 * `render()` liefert den lokalen Monitor-Ausgang. Dadurch kann der V2-Live-Sink
 * dieselbe MAIN/MON/PLUGIN/MIX-Umschaltung wie V1 abbilden, ohne den MAIN-Bus
 * zu verändern. Die Klasse enthält keine WebAudio-/AudioWorklet-API.
 */
import { AudioGraph } from './AudioGraph';
import { HeadphoneCueMixer } from './headphoneCueMix';
import { BaseNode, GainNode, MasterSumNode, SourceNode, StereoPanNode, StereoSumNode } from './nodes/basicNodes';
import {
  DspFilterNode,
  DynamicsNode,
  EffectNode,
  MasteringNode,
  ParametricEqNode,
} from './nodes/processingNodes';
import { MasteringCompareNode } from './nodes/masteringCompareNode';
import { HqReverbNode, ModMatrixNode } from './nodes/optionalDspNodes';
import { PdcDelayNode } from './nodes/pdcDelayNode';
import { DjChannelFilterNode } from './nodes/djChannelFilterNode';
import { DeskChannelEqNode } from './nodes/deskChannelEqNode';
import { MasterHighpassNode } from './nodes/masterHighpassNode';
import { SpatialSendReturnNode } from './nodes/spatialSendReturnNode';
import { FxSendReturnNode, type EffectSendParamName } from './nodes/fxSendReturnNode';
import { masteringLookaheadSamples } from '../dsp/masteringDynamics';
import { BACKEND_MAIN_LIMITER_ON, backendMainLimiterSettings } from '../dsp/backendMainLimiter';
import { masterToneSettings } from '../dsp/masterTone';
import { MakeupRamp } from '../dsp/loudnessFollow';
import { BackendMainGainRamp, backendMainMasterGain, mainOutputGain } from '../dsp/backendMainMasterGain';
import { deskMasterLevel } from '../mixer/deskChannel';
import { sourceDspTargeted } from '../dsp/sourceDsp';
import { DSP_MAX_FILTERS, masterEqOverrides } from '../dsp/masterSuiteSettings';
import { MacroFilterNode, MasterSuiteNode, MasterToneNode, SourceDspNode } from './nodes/mainParityNodes';
import { DESK_LINE_NUMBERS, SOURCE_CHANNEL_NUMBERS } from '../../plugins/sourceChannels';
import { oversamplingLatencySamples } from '../dsp/oversampling';
import { V2ChannelStripGraph, V2_CHANNELS, type V2Channel } from './V2StudioGraph';
import { defaultMonitorPlan, type MonitorRoutingPlan } from './monitorRouting';
import type { IAudioNode, IProcessingContext } from './types';
import {
  WorkletWatchdog,
  guardProcessorBlock,
  PROCESSOR_WATCHDOG_PLUGINS,
  PROCESSOR_WATCHDOG_CLIP_LEVEL,
  WATCHDOG_CLIP_HOLD_MS,
  type ProcessorWatchdogPlugin,
} from './live/workletWatchdog';
import { PluginTimeBudget, resolveFineClock } from './live/pluginTimeBudget';
import { EQ_BANDS, EQ_BAND_COUNT, EQ_DEFAULT_SLOPE, sanitizeEqBandGains, sanitizeEqBandShapes, sanitizeEqChannelModes, sanitizeEqPreampDb, type EqBandType, type EqChannelMode } from '../../../shared/eqBands';

/**
 * TODO 2.4 A1: Haupt-EQ des Monitors = dieselben 12 SSOT-Bänder wie Backend-Main/PA
 * (`server/backendMainProcessors.ts`, gleiche IDs `b0`…`b11`). Gains, ab C2 auch Typ/Steilheit je Band.
 */
export const MONITOR_MASTER_EQ_SPECS = EQ_BANDS.map((band, index) => ({
  id: `b${index}`,
  type: band.type,
  freq: band.freq,
  q: band.q,
}));
const MASTER_EQ_BAND_IDS: readonly string[] = MONITOR_MASTER_EQ_SPECS.map((spec) => spec.id);

export interface V2MonitorRenderResult {
  /** Post-Fader-Master (Hauptmischung, wird durch Monitor-Wahl nicht verändert). */
  main: Float32Array[] | null;
  /** Pre-Fader-Cue-Bus (PFL-Mix des lokalen Users). */
  cue: Float32Array[] | null;
  /** Lokaler Monitor-Ausgang (MAIN, Cue/MON oder MIX). */
  monitor: Float32Array[] | null;
  /** TODO G7: privater DJ-Kopfhörerausgang (Cue/Mix), still ohne `headphoneCue`. */
  headphone: Float32Array[] | null;
}

const SILENCE = (len: number): Float32Array => new Float32Array(len);
/** Kanalnummer → Quell-Plugin bzw. Pultkanal (`SOURCE_CHANNEL_NUMBERS`, `DESK_LINE_NUMBERS`, gleiche Zuordnung wie Backend-Main). */
const CHANNEL_SOURCE: Record<number, string> = Object.fromEntries([...Object.entries(SOURCE_CHANNEL_NUMBERS), ...Object.entries(DESK_LINE_NUMBERS)].map(([id, ch]) => [ch, id]));

/**
 * TODO 3.5 Lücke 4: Master-Gain des Backend-Main im Monitor – gleiche Einstellung
 * (`backendMainMasterGain`), gleiche Rampe (`BackendMainGainRamp`), gleiche Position
 * (nach dem Haupt-EQ, vor dem Limiter). Allokationsfrei nach dem ersten Block.
 */
export class BackendMasterGainNode extends BaseNode {
  private readonly ramp = new BackendMainGainRamp();
  private gains = new Float32Array(0);
  private target = 1;
  private masterGain = 1;
  private deskLevel = 1;
  /** masterMONK „Lautheit angleichen“: folgt dem Wert des Backend-Main mit derselben Rampe. */
  private makeup: MakeupRamp | null = null;
  private makeupTarget = 0;

  constructor(id: string) { super(id, 'gain', 1, 1); }

  /** Gain aus „Lautheit angleichen“ in dB, wie ihn der Backend-Main meldet (0 = aus). */
  setMakeupDb(db: number): void {
    if (!Number.isFinite(db)) return;
    this.makeupTarget = db;
    this.makeup?.setTarget(db);
  }

  /** masterMONK-Gain (`backendMainMasterGain`, 0..2). */
  setTarget(value: number): void {
    if (Number.isFinite(value)) this.masterGain = Math.max(0, Math.min(2, value));
    this.target = mainOutputGain(this.masterGain, this.deskLevel);
  }
  /** TODO 3.5 (c): Pult-Master-Fader (`deskMasterLevel`), gleiche Stufe/Rampe wie Backend-Main. */
  setDeskLevel(value: unknown): void {
    this.deskLevel = deskMasterLevel(value);
    this.target = mainOutputGain(this.masterGain, this.deskLevel);
  }
  get targetGain(): number { return this.target; }

  process(ctx: IProcessingContext): void {
    const input = this.inputBuffer(ctx);
    const len = input?.[0]?.length ?? ctx.bufferSize;
    if (this.gains.length !== len) this.gains = new Float32Array(len);
    this.ramp.fill(this.target, ctx.sampleRate, this.gains, len);
    if (!this.makeup) { this.makeup = new MakeupRamp(ctx.sampleRate); this.makeup.setTarget(this.makeupTarget); }
    if (!this.makeup.idle) for (let i = 0; i < len; i++) this.gains[i] *= this.makeup.advance();
    if (!input) { this.outputs[0].buffer = null; return; }
    const out = this.ensureOutput(input.length, len);
    for (let ch = 0; ch < input.length; ch++) {
      const src = input[ch], dst = out[ch];
      for (let i = 0; i < len; i++) dst[i] = src[i] * this.gains[i];
    }
    this.outputs[0].buffer = out;
  }

  reset(): void { this.ramp.reset(); this.makeup?.reset(); this.makeup?.setTarget(this.makeupTarget); this.outputs[0].buffer = null; }
}

export class V2MonitorGraph extends V2ChannelStripGraph {
  readonly graph = new AudioGraph();
  /** Pre-Fader-Cue-Tap-Gain je Kanal (0..2, aus MonitorRoutingPlan.cueTracks). */
  readonly cueGains = new Map<V2Channel, GainNode>();
  readonly mainBus: MasterSumNode;
  readonly cueBus: StereoSumNode;
  /** TODO 2.1: Post-Fader-Send je Kanal → effectMONK-Return auf die Main-Summe (wie Backend-Main). */
  readonly fxSendReturn: FxSendReturnNode;
  /** TODO 3.5 Lücke 5: Spatial-Send/Return wie Backend-Main (Stereo-Matrix pan/width). */
  readonly spatialSendReturn: SpatialSendReturnNode;
  /** Master-Kette (TODO 3.5, wie Backend-Main): DSP (nur Makro 1) → Hochpass → ModMatrix (aus) → Reverb/FX (nur Makro 3) → EQ → Master-Gain → Input/Low Cut/Tilt → Dynamics (aus) → Backend-Limiter. */
  readonly masterEq: ParametricEqNode;
  readonly masterDsp: DspFilterNode;
  /** Altpfad `setMasterDsp`-Hochpass (≤ 20 Hz = Bypass); Makro 1 läuft über `masterMacroFilter`. */
  readonly masterHighpass: MasterHighpassNode;
  /** TODO 3.5 (b): Makro 1 auf der Summe – dieselbe Rechnung wie Backend-Main (`SmoothedSwitchFilter`). */
  readonly masterMacroFilter: MacroFilterNode;
  /** TODO 3.5 (a): dspMONK je Quelle im Kanalzug (vor dem DJ-Kanal-EQ), wie Backend-Main. */
  readonly sourceDsps = new Map<V2Channel, SourceDspNode>();
  private sourceDspSignature = '';
  /** FEAT-P3-002: optionale DSP-Bausteine (bypass-transparent, Default aus). */
  readonly masterModMatrix: ModMatrixNode;
  readonly masterReverb: HqReverbNode;
  readonly masterFx: EffectNode;
  readonly masterDynamics: DynamicsNode;
  /** TODO 3.5 Lücke 4: Backend-Master-Gain nach dem EQ (gemeinsame Quelle). */
  readonly masterOutputGain: BackendMasterGainNode;
  /** masterMONK Input/Low Cut/Tilt, Rechnung wie Backend-Main. Hinter dem Master-Gain, damit A/B „ohne Mastering“ davor abgreift. */
  readonly masterTone: MasterToneNode;
  /** Mastering-Ketten wie im Backend-Main (Betreiber 2026-12-29): dspMONK vor, masterMONK hinter `masterTone`. */
  readonly dspSuite: MasterSuiteNode;
  readonly masterSuite: MasterSuiteNode;
  /** A/B-Vergleich: ungemasterter Weg (vor masterMONK) mit demselben Main-Pegel. */
  private readonly compareGain: BackendMasterGainNode;
  readonly masterMastering: MasteringNode;
  /** TODO J6: pegelgleicher A/B des masterMONK – nur lokaler Monitor. */
  readonly masterCompare: MasteringCompareNode;
  /** TODO K1: Watchdog der Master-Inserts (Index = PROCESSOR_WATCHDOG_PLUGINS). */
  readonly processorWatchdog: WorkletWatchdog;
  private readonly processorNodes: IAudioNode[];
  /** TODO K1 (a): Rechenzeit je Master-Insert; `available === false` ohne Feintimer. */
  readonly processorTimeBudget: PluginTimeBudget;

  /** TODO K1: Bypass eines Master-Inserts aufheben; Zustand (z. B. NaN im Filter) wird geleert. */
  resetProcessorWatchdog(pluginId: ProcessorWatchdogPlugin): void {
    const idx = PROCESSOR_WATCHDOG_PLUGINS.indexOf(pluginId);
    if (idx < 0) return;
    this.processorNodes[idx].reset();
    this.processorWatchdog.reset(idx);
  }
  /** RT-AUDIT-P0-004: PDC des Cue-Wegs (= Mastering-Lookahead) vor dem Monitor-Mischer. */
  readonly cuePdc: PdcDelayNode;
  /** Lokaler MAIN-Abhörpegel (0/1 für MAIN/MON-Umschaltung). */
  readonly mainMonitorGainNode: GainNode;
  /** Lokaler Cue-Abhörpegel (0..1, aus MonitorRoutingPlan.cueGain). */
  readonly cueMonitorGainNode: GainNode;
  readonly monitorBus: StereoSumNode;

  private routingPlan: MonitorRoutingPlan;
  /** Zuletzt gültige 10 Haupt-EQ-Gains (dB); Puffer für die Prüfung ohne Allokation. */
  private readonly masterEqGains = new Float64Array(EQ_BAND_COUNT);
  private readonly masterEqScratch = new Float64Array(EQ_BAND_COUNT);
  private masterEqPreampDb = 0;
  /** TODO 2.4 C2: Typ/Steilheit je Band (Start: SSOT), plus Prüf-Puffer. */
  private readonly masterEqTypes: EqBandType[] = EQ_BANDS.map((b) => b.type);
  private readonly masterEqSlopes = new Int32Array(EQ_BAND_COUNT).fill(EQ_DEFAULT_SLOPE);
  /** TODO 2.4 C3: Kanalmodus je Band (wie Backend-Main). */
  private readonly masterEqChannels: EqChannelMode[] = EQ_BANDS.map(() => 'stereo');
  private readonly masterEqChannelScratch: EqChannelMode[] = EQ_BANDS.map(() => 'stereo');
  private readonly masterEqTypeScratch: EqBandType[] = EQ_BANDS.map((b) => b.type);
  private readonly masterEqSlopeScratch = new Int32Array(EQ_BAND_COUNT);
  /**
   * RT-AUDIT-P0-002: EIN Ergebnisobjekt für alle `render()`-Aufrufe (vorher ein
   * neues Objekt pro Block). Der Aufrufer liest es bis zum nächsten Render.
   */
  private readonly renderResult: V2MonitorRenderResult = { main: null, cue: null, monitor: null, headphone: null };
  /** TODO G7: zweiter Ausgang (DJ-Kopfhörer) – liest nur fertige Puffer, ändert MAIN/Monitor nicht. */
  readonly headphoneMixer: HeadphoneCueMixer;

  constructor(sampleRate = 48000, blockSize = 128) {
    super();
    this.routingPlan = defaultMonitorPlan('MON1');
    this.headphoneMixer = new HeadphoneCueMixer(blockSize);
    // Vorletzter Eingang der Summe = FX-Return, letzter = Spatial-Return (beide `null`, solange aus).
    this.mainBus = new MasterSumNode('main:sum', V2_CHANNELS.length + 2);
    this.spatialSendReturn = new SpatialSendReturnNode('main:spatial-send-return', V2_CHANNELS.length);
    this.fxSendReturn = new FxSendReturnNode('main:fx-send-return', V2_CHANNELS.length);
    this.cueBus = new StereoSumNode('cue:sum', V2_CHANNELS.length, 1, 2);
    // AUDIO-P0-004: Master-Inserts im V2-Live-Graph. Defaults sind Bypass bzw.
    // V1-äquivalent (Mastering immer aktiv, Dynamics als Bypass-Insert).
    this.masterEq = new ParametricEqNode('master:eq', MONITOR_MASTER_EQ_SPECS);
    this.masterDsp = new DspFilterNode('master:dsp');
    this.masterDsp.cutoff.setValue(20000);
    this.masterDsp.depth.setValue(0);
    this.masterDsp.drive.setValue(0);
    this.masterHighpass = new MasterHighpassNode('master:highpass');
    this.masterMacroFilter = new MacroFilterNode('master:macro-filter');
    // FEAT-P3-002: optionale Bausteine liegen zwischen DSP und FX; Default aus
    // (bypass-transparent), damit die Einbindung die V2-Parität nicht ändert.
    this.masterModMatrix = new ModMatrixNode('master:mod-matrix');
    this.masterModMatrix.setEnabled(false);
    this.masterReverb = new HqReverbNode('master:hq-reverb');
    this.masterReverb.setEnabled(false);
    this.masterFx = new EffectNode('master:fx');
    this.masterFx.wet.setValue(0);
    this.masterDynamics = new DynamicsNode('master:dynamics');
    this.masterDynamics.setEnabled(false);
    this.masterOutputGain = new BackendMasterGainNode('master:backend-gain');
    this.masterTone = new MasterToneNode('master:tone', sampleRate);
    this.dspSuite = new MasterSuiteNode('master:dsp-suite', sampleRate, DSP_MAX_FILTERS);
    this.masterSuite = new MasterSuiteNode('master:suite', sampleRate);
    this.compareGain = new BackendMasterGainNode('monitor:compare-gain');
    this.masterMastering = new MasteringNode('master:mastering', sampleRate);
    // TODO 3.5 / AGENTS.md #8: die Master-Stufe ist der Backend-Main-Limiter
    // (gemeinsame Quelle `backendMainLimiter.ts`). Default wie Backend: AN
    // (Betreiber 2026-12-15, Ceiling −1,0 dBFS). Lookahead/PDC unverändert.
    this.masterMastering.setBackendLimiter(BACKEND_MAIN_LIMITER_ON);
    // Kapazität: Lookahead bei 192 kHz plus großzügige Blocklänge (allokationsfrei).
    this.masterCompare = new MasteringCompareNode('monitor:master-compare', masteringLookaheadSamples(192000) + 8192);
    // DSP-P1-OVS-001: Kapazität für Lookahead + Saettiger-Oversampling (4x
    // linearphasig als Obergrenze, bei 192 kHz), damit das Zuschalten des
    // Drive die Cue-PDC ohne Allokation im Audio-Thread nachzieht.
    this.cuePdc = new PdcDelayNode(
      'cue:pdc',
      masteringLookaheadSamples(sampleRate),
      masteringLookaheadSamples(Math.max(sampleRate, 192000)) + oversamplingLatencySamples(4, 'linear')
        + 2 * oversamplingLatencySamples(2, 'minimum'),
    );
    this.mainMonitorGainNode = new GainNode('monitor:main-gain', 1);
    this.cueMonitorGainNode = new GainNode('monitor:cue-gain', 0);
    this.monitorBus = new StereoSumNode('monitor:sum', 2, 1, 2);

    this.graph.addNode(this.mainBus);
    this.graph.addNode(this.fxSendReturn);
    this.graph.connect(this.fxSendReturn.outputs[0], this.mainBus.inputs[V2_CHANNELS.length]);
    this.graph.addNode(this.spatialSendReturn);
    this.graph.connect(this.spatialSendReturn.outputs[0], this.mainBus.inputs[V2_CHANNELS.length + 1]);
    this.graph.addNode(this.cueBus);
    this.graph.addNode(this.masterEq);
    this.graph.addNode(this.masterDsp);
    this.graph.addNode(this.masterHighpass);
    this.graph.addNode(this.masterMacroFilter);
    this.graph.addNode(this.masterModMatrix);
    this.graph.addNode(this.masterReverb);
    this.graph.addNode(this.masterFx);
    this.graph.addNode(this.masterDynamics);
    this.graph.addNode(this.dspSuite);
    this.graph.addNode(this.masterTone);
    this.graph.addNode(this.masterSuite);
    this.graph.addNode(this.compareGain);
    this.graph.addNode(this.masterOutputGain);
    this.graph.addNode(this.masterMastering);
    this.graph.addNode(this.masterCompare);
    this.graph.addNode(this.cuePdc);
    this.graph.addNode(this.mainMonitorGainNode);
    this.graph.addNode(this.cueMonitorGainNode);
    this.graph.addNode(this.monitorBus);
    // MAIN: Summe → Processing-Kette → lokaler MAIN-Abhörpegel.
    // TODO 3.5: Reihenfolge wie Backend-Main – Makro 1 (Hochpass) und Build-up
    // (Reverb/FX) VOR dem Haupt-EQ, danach die Limiter-Stufe.
    this.graph.connect(this.mainBus.outputs[0], this.masterDsp.inputs[0]);
    this.graph.connect(this.masterDsp.outputs[0], this.masterHighpass.inputs[0]);
    this.graph.connect(this.masterHighpass.outputs[0], this.masterMacroFilter.inputs[0]);
    this.graph.connect(this.masterMacroFilter.outputs[0], this.masterModMatrix.inputs[0]);
    this.graph.connect(this.masterModMatrix.outputs[0], this.masterReverb.inputs[0]);
    this.graph.connect(this.masterReverb.outputs[0], this.masterFx.inputs[0]);
    this.graph.connect(this.masterFx.outputs[0], this.masterEq.inputs[0]);
    this.graph.connect(this.masterEq.outputs[0], this.dspSuite.inputs[0]);
    this.graph.connect(this.dspSuite.outputs[0], this.masterTone.inputs[0]);
    this.graph.connect(this.masterTone.outputs[0], this.masterSuite.inputs[0]);
    this.graph.connect(this.masterSuite.outputs[0], this.masterOutputGain.inputs[0]);
    this.graph.connect(this.masterOutputGain.outputs[0], this.masterDynamics.inputs[0]);
    this.graph.connect(this.masterDynamics.outputs[0], this.masterMastering.inputs[0]);
    // TODO J6: A/B-Stufe nur im Abhörweg; `main` bleibt der MasteringNode-Ausgang.
    this.graph.connect(this.masterMastering.outputs[0], this.masterCompare.inputs[0]);
    this.graph.connect(this.dspSuite.outputs[0], this.compareGain.inputs[0]);
    this.graph.connect(this.compareGain.outputs[0], this.masterCompare.inputs[1]);
    // TODO K1: Watchdog je Master-Insert (EQ/DSP/FX/Mastering): NaN/Inf oder
    // Dauerübersteuerung über +12 dBFS → transparenter Bypass dieses Inserts.
    this.processorWatchdog = new WorkletWatchdog(
      PROCESSOR_WATCHDOG_PLUGINS.length, sampleRate, blockSize, WATCHDOG_CLIP_HOLD_MS, PROCESSOR_WATCHDOG_CLIP_LEVEL,
    );
    this.processorNodes = [this.masterEq, this.masterDsp, this.masterFx, this.masterMastering];
    // TODO K1 (a): Zeitbudget je Master-Insert, nur mit echtem Feintimer.
    this.processorTimeBudget = new PluginTimeBudget(this.processorNodes.length, resolveFineClock(), sampleRate, blockSize);
    const tb = this.processorTimeBudget;
    this.processorNodes.forEach((node, idx) => {
      const out = node.outputs[0];
      const inp = node.inputs[0];
      if (tb.available) this.graph.setPreProcess(node, () => tb.begin(idx));
      this.graph.setPostProcess(node, () => {
        if (tb.available) tb.end(idx);
        guardProcessorBlock(this.processorWatchdog, idx, inp.connections[0]?.buffer, out.buffer);
      });
    });
    this.graph.connect(this.masterCompare.outputs[0], this.mainMonitorGainNode.inputs[0]);
    this.graph.connect(this.cueBus.outputs[0], this.cuePdc.inputs[0]);
    this.graph.connect(this.cuePdc.outputs[0], this.cueMonitorGainNode.inputs[0]);
    this.graph.connect(this.mainMonitorGainNode.outputs[0], this.monitorBus.inputs[0]);
    this.graph.connect(this.cueMonitorGainNode.outputs[0], this.monitorBus.inputs[1]);

    V2_CHANNELS.forEach((track, i) => {
      const source = new SourceNode(`source:${track}`, [SILENCE(blockSize)], sampleRate);
      // TODO 3.5 (a): dspMONK je Quelle vor dem DJ-Kanal-EQ (Position wie Backend-Main).
      const sourceDsp = new SourceDspNode(`source-dsp:${track}`, CHANNEL_SOURCE[i + 1] ?? track);
      // DJ-Kanal-EQ Hi/Mid/Low (Betreiber 2026-12-15) vor Kanalfilter und Summe, also vor eqMONK.
      const deskEq = new DeskChannelEqNode(`desk-eq:${track}`);
      const filter = new DjChannelFilterNode(`filter:${track}`);
      const gain = new GainNode(`gain:${track}`, 1);
      // Pan-Gesetz wie Backend-Main/PA (linear, Mitte = Einheit; `src/core/mixer/panLaw.ts`).
      const pan = new StereoPanNode(`pan:${track}`, 0, 'balance');
      const cueGain = new GainNode(`cue-gain:${track}`, 1);
      this.graph.addNode(source);
      this.graph.addNode(sourceDsp);
      this.graph.addNode(deskEq);
      this.graph.addNode(filter);
      this.graph.addNode(gain);
      this.graph.addNode(pan);
      this.graph.addNode(cueGain);
      // MAIN: post-fader (EQ → Filter → Gain → Pan → MasterSum)
      this.graph.connect(source.outputs[0], sourceDsp.inputs[0]);
      this.graph.connect(sourceDsp.outputs[0], deskEq.inputs[0]);
      this.graph.connect(deskEq.outputs[0], filter.inputs[0]);
      this.graph.connect(filter.outputs[0], gain.inputs[0]);
      this.graph.connect(gain.outputs[0], pan.inputs[0]);
      this.graph.connect(pan.outputs[0], this.mainBus.inputs[i]);
      this.graph.connect(pan.outputs[0], this.fxSendReturn.inputs[i]);
      this.graph.connect(pan.outputs[0], this.spatialSendReturn.inputs[i]);
      // Cue/PFL: pre-fader (nach dem Kanalfilter) parallel zum Kanalzug
      this.graph.connect(filter.outputs[0], cueGain.inputs[0]);
      this.graph.connect(cueGain.outputs[0], this.cueBus.inputs[i]);
      this.sources.set(track, source);
      this.filters.set(track, filter);
      this.deskEqs.set(track, deskEq);
      this.sourceDsps.set(track, sourceDsp);
      this.gains.set(track, gain);
      this.pans.set(track, pan);
      this.cueGains.set(track, cueGain);
    });

    this.graph.compile();
  }

  get monitorPlan(): MonitorRoutingPlan {
    return this.routingPlan;
  }

  setMasterGain(value: number): void {
    this.mainBus.masterGain.setValue(Math.max(0, Math.min(2, value)));
  }

  // -------------------------------------------------------------------------
  // AUDIO-P0-004: Master-Processing-Setter (EQ/DSP/FX/Dynamics/Mastering)
  // -------------------------------------------------------------------------

  /**
   * TODO 2.4 A2: alle 10 Haupt-EQ-Gains (dB, SSOT-Reihenfolge). Falsche Länge
   * oder nicht-finite Werte verwerfen den Satz (`false`); Gains auf ±24 dB geklemmt.
   * TODO 2.4 B3: `preampDb` = Vorpegel vor den Bändern (fehlend/ungültig = 0 dB).
   */
  /** TODO 2.4 C4: Glocken des Haupt-EQ im Monitor als matched-Entwurf (wie Backend `design: 'matched'`). */
  setMasterEqDesign(matched: boolean): void {
    this.masterEq.setMatchedDesign(matched);
  }

  setMasterEqBands(
    gains: ArrayLike<number>,
    preampDb?: number,
    types?: ArrayLike<unknown> | null,
    slopes?: ArrayLike<unknown> | null,
    channels?: ArrayLike<unknown> | null,
    design?: unknown,
  ): boolean {
    if (!sanitizeEqBandGains(gains, this.masterEqScratch)) return false;
    // TODO 2.4 C4: Entwurf der Glocken; fehlend/ungültig = bisheriger Stand.
    if (design === 'matched' || design === 'rbj') this.masterEq.setMatchedDesign(design === 'matched');
    // TODO 2.4 C3: Kanalmodi je Band; fehlend = bisheriger Stand.
    if (channels != null) {
      if (!sanitizeEqChannelModes(channels, this.masterEqChannelScratch)) return false;
      for (let i = 0; i < EQ_BAND_COUNT; i++) {
        this.masterEqChannels[i] = this.masterEqChannelScratch[i];
        this.masterEq.setBandChannel(i, this.masterEqChannels[i]);
      }
    }
    // TODO 2.4 C2: Typ/Steilheit je Band; fehlen beide, bleibt der bisherige Stand.
    if (types != null || slopes != null) {
      if (!sanitizeEqBandShapes(types ?? null, slopes ?? null, this.masterEqTypeScratch, this.masterEqSlopeScratch)) return false;
      for (let i = 0; i < EQ_BAND_COUNT; i++) {
        this.masterEqTypes[i] = this.masterEqTypeScratch[i];
        this.masterEqSlopes[i] = this.masterEqSlopeScratch[i];
        this.masterEq.setBandShape(i, this.masterEqTypes[i], this.masterEqSlopes[i]);
      }
    }
    this.masterEqPreampDb = sanitizeEqPreampDb(preampDb);
    this.masterEq.setPreampDb(this.masterEqPreampDb);
    for (let i = 0; i < EQ_BAND_COUNT; i++) {
      this.masterEqGains[i] = this.masterEqScratch[i];
      this.masterEq.setBandGain(MASTER_EQ_BAND_IDS[i], this.masterEqScratch[i]);
    }
    return true;
  }

  /**
   * TODO 2.4 C1: Vergleichs-Pegel (dB, ±12) und Delta-Solo nur im lokalen
   * Monitor (Main-Anteil). Unabhängig vom gespeicherten Vorpegel.
   */
  setMasterEqCompare(gainDb: number, deltaSolo: boolean): void {
    this.masterEq.setCompare(gainDb, deltaSolo);
  }

  /** Zuletzt angewandte 10 Haupt-EQ-Gains (Kopie, für Tests/Diagnose). */
  getMasterEqBands(): number[] {
    return Array.from(this.masterEqGains);
  }

  /** TODO 2.4 C2: zuletzt angewandte Typen/Steilheiten je Band (Kopien). */
  getMasterEqShapes(): { types: EqBandType[]; slopes: number[]; channels: EqChannelMode[] } {
    return { types: this.masterEqTypes.slice(), slopes: Array.from(this.masterEqSlopes), channels: this.masterEqChannels.slice() };
  }

  /** Zuletzt angewandter Vorpegel (dB). */
  getMasterEqPreampDb(): number {
    return this.masterEqPreampDb;
  }

  /** DSP-Filter (dynamisches Lowpass + Drive) plus Master-Hochpass (Hz, ≤ 20 = aus). */
  setMasterDsp(cutoff: number, resonance: number, depth: number, drive: number, highpassHz?: number): void {
    if (highpassHz !== undefined) this.masterHighpass.setFrequency(highpassHz);
    if (Number.isFinite(cutoff)) this.masterDsp.cutoff.setValue(cutoff);
    if (Number.isFinite(resonance)) this.masterDsp.resonance.setValue(resonance);
    if (Number.isFinite(depth)) this.masterDsp.depth.setValue(depth);
    if (Number.isFinite(drive)) this.masterDsp.drive.setValue(drive);
  }

  /** TODO 3.5 (b): Makro 1 (mixerMONK `macros.flt`, −1..1) – Rechnung wie Backend-Main. */
  setMasterMacroFilter(value: number): void {
    this.masterMacroFilter.setValue(value);
  }

  /**
   * TODO 3.5 (a): dspMONK je Quelle aus dem Session-Stand (`monitorSourceDspState`):
   * Autorität, `dsp.backendMain`-Parameter (inkl. `targets`) und Epoche. Ein Wechsel von
   * Aktiv/Epoche setzt den Filterzustand zurück wie im Backend-Main.
   */
  setSourceDsp(active: boolean, parameters: Record<string, unknown>, epoch: string): void {
    const signature = `${active}|${epoch}`;
    const renew = signature !== this.sourceDspSignature;
    this.sourceDspSignature = signature;
    this.dspSuite.configure(active, parameters.suite);
    V2_CHANNELS.forEach((track, i) => {
      const node = this.sourceDsps.get(track);
      if (!node) return;
      const id = CHANNEL_SOURCE[i + 1];
      if (renew) node.renew();
      node.setDsp(active && id !== undefined && sourceDspTargeted(parameters, id), parameters);
    });
  }

  /** TODO 3.5 (c): Pult-Master-Fader (Main-Pegel) – gleiche Stufe wie Backend-Main. */
  setDeskMasterLevel(value: number): void {
    this.masterOutputGain.setDeskLevel(value);
    this.compareGain.setDeskLevel(value);
  }

  /**
   * DSP-P1-OVS-001: Oversampling des Master-DSP-Saettigers (1 = aus, 2, 4).
   * Die Zusatzlatenz geht in `mainLatencySamples` und die Cue-PDC ein.
   */
  setMasterDspOversampling(factor: number): void {
    this.masterDsp.setOversampling(factor);
  }

  /** Master-FX (Reverb/Delay/Chorus/Bitcrusher-Mix). */
  setMasterFx(wet: number, feedback: number, rate: number, depth: number): void {
    if (Number.isFinite(wet)) this.masterFx.wet.setValue(wet);
    if (Number.isFinite(feedback)) this.masterFx.feedback.setValue(feedback);
    if (Number.isFinite(rate)) this.masterFx.rate.setValue(rate);
    if (Number.isFinite(depth)) this.masterFx.depth.setValue(depth);
  }

  /** TODO 2.1: Pult-Send eines Kanals (mixerMONK `c.send`, 0..1, post-fader). */
  setChannelSend(track: V2Channel, value: number): void {
    this.fxSendReturn.setDeskSend(V2_CHANNELS.indexOf(track), value);
  }

  /** TODO 2.1: Makro 2 skaliert nur die Pult-Sends (wie Backend-Main). */
  setSendMacro(value: number): void {
    this.fxSendReturn.setMacro(value);
  }

  /** TODO 2.1: effectMONK auf dem Send-Bus (aktiv + Parameter wie Backend-Main). */
  /** TODO 3.5 Lücke 5: spatialMONK-Return aus dem Session-Stand (`monitorSpatialReturnState`). */
  setSpatialReturn(active: boolean, params: { pan?: unknown; width?: unknown }, sourceSends?: ArrayLike<unknown>): void {
    this.spatialSendReturn.setSpatial(active, params, sourceSends);
  }

  setSendEffect(active: boolean, params: Partial<Record<EffectSendParamName, unknown>>, sourceSends?: ArrayLike<unknown>): void {
    this.fxSendReturn.setEffect(active, params, sourceSends);
  }

  // -------------------------------------------------------------------------
  // FEAT-P3-002: optionale DSP-Bausteine (Mod-Matrix + HQ-Reverb)
  // -------------------------------------------------------------------------

  /** Modulations-Matrix: LFO → Master-Gain (bypass, wenn aus/Tiefe 0). */
  setMasterModMatrix(enabled: boolean, rate: number, depth: number): void {
    this.masterModMatrix.setEnabled(enabled);
    if (Number.isFinite(rate)) this.masterModMatrix.rate.setValue(rate);
    if (Number.isFinite(depth)) this.masterModMatrix.depth.setValue(depth);
  }

  /** HQ-Reverb (4-Leitungs-FDN) auf dem Master. */
  setMasterReverb(enabled: boolean, mix: number, decayS: number, damping: number, sizeScale?: number): void {
    this.masterReverb.setEnabled(enabled);
    if (Number.isFinite(mix)) this.masterReverb.mix.setValue(mix);
    if (Number.isFinite(decayS)) this.masterReverb.decayS.setValue(decayS);
    if (Number.isFinite(damping)) this.masterReverb.damping.setValue(damping);
    if (sizeScale !== undefined && Number.isFinite(sizeScale)) this.masterReverb.sizeScale.setValue(sizeScale);
  }

  /** Dynamics-Insert (Soft-Knee-Kompressor). */
  setMasterDynamics(enabled: boolean, threshold: number, ratio: number, makeup: number): void {
    this.masterDynamics.setEnabled(enabled);
    if (Number.isFinite(threshold)) this.masterDynamics.threshold.setValue(threshold);
    if (Number.isFinite(ratio)) this.masterDynamics.ratio.setValue(ratio);
    if (Number.isFinite(makeup)) this.masterDynamics.makeup.setValue(makeup);
  }

  /**
   * TODO J6: A/B des masterMONK im lokalen Monitor – A = vor dem Mastering
   * (um den Lookahead verzögert), B = gemastert; Vergleichs-Pegel ±12 dB.
   * Wirkt nicht auf `render().main`/`renderMain()`.
   */
  setMasterCompare(bypass: boolean, gainDb: number): void {
    this.masterCompare.setCompare(bypass, gainDb);
  }

  /**
   * Frühere Monitor-Mastering-Stufe (Kompressor + Limiter). TODO 3.5: die
   * Stufe bildet nur noch die Master-Stufe des Backend-Main nach (Kompressorstufe und
   * Limiter mit deren Werten, `setMasterLimiter`), ohne eigene Regler. Aufrufe bleiben für die API-Stabilität erhalten,
   * ändern den Monitor aber nicht mehr (sonst wiche er von Main/PA ab).
   */
  setMasterMastering(_threshold: number, _ratio: number, _makeup: number, _ceiling: number): void {
    /* bewusst ohne Wirkung, siehe oben */
  }

  /**
   * TODO 3.5: Backend-Main-Limiter nachbilden – masterMONK-Session-Settings
   * `backendMain` und Plugin-aktiv wie `mainProcessorSnapshot`. Default an; nur
   * gespeichertes `limiter.active: false` schaltet aus; Ceiling/Release/True-Peak wie Backend.
   */
  setMasterLimiter(pluginActive: boolean, parameters: unknown, makeupDb = 0): void {
    const suite = (parameters as { suite?: unknown } | null)?.suite;
    this.masterOutputGain.setMakeupDb(makeupDb);
    this.compareGain.setMakeupDb(makeupDb);
    this.masterSuite.configure(pluginActive, suite);
    this.masterEq.setBypassed(masterEqOverrides(pluginActive, suite));
    this.masterMastering.setBackendLimiter(backendMainLimiterSettings(pluginActive, parameters));
    this.masterTone.setSettings(masterToneSettings(pluginActive, (parameters as { rack?: unknown } | null)?.rack));
    // TODO 3.5 Lücke 4: dieselbe Nachricht trägt den Backend-Master-Gain (masterMONK `backendMain`).
    this.masterOutputGain.setTarget(backendMainMasterGain(pluginActive, parameters));
    this.compareGain.setTarget(backendMainMasterGain(pluginActive, parameters));
  }

  /** Übernimmt einen MonitorRoutingPlan (MAIN/MON/PLUGIN/MIX) in den V2-Graph. */
  applyMonitorPlan(plan: MonitorRoutingPlan): void {
    if (!plan) return;
    // RT-AUDIT-P0-007-F1: strukturloser Plan (NaN/Inf) würde die Monitor-Gains
    // dauerhaft stumm schalten (NaN in den Gain-Nodes). Ungültige Pläne werden
    // komplett verworfen – der letzte gültige Zustand bleibt erhalten.
    if (!Number.isFinite(plan.mainMonitorGain) || !Number.isFinite(plan.cueGain)) return;
    // UI-2026-11-06-003: lokaler Kopfhörerpegel. Er steckt bereits im
    // übergebenen `mainMonitorGain` (Facade: Policy × Regler) – hier wird NICHT
    // noch einmal multipliziert. Ein ungültiger Roh-Wert wird verworfen, statt
    // einen NaN-Plan zu übernehmen.
    if (plan.localMonitorGain !== undefined && !Number.isFinite(plan.localMonitorGain)) return;
    for (const track of V2_CHANNELS) {
      const v = plan.cueTracks?.[track];
      if (v !== undefined && !Number.isFinite(v)) return;
    }
    if (plan.headphoneCue && (!Number.isFinite(plan.headphoneCue.mix) || !Number.isFinite(plan.headphoneCue.gain))) return;
    this.routingPlan = plan;
    this.headphoneMixer.setTarget(plan.headphoneCue);
    // `GainNode.gain` ist ein AudioParameter mit 10-ms-Glättung (One-Pole in
    // `AudioParameter.nextSmoothed`) – der Regler springt nicht, er rampt.
    this.mainMonitorGainNode.gain.setValue(plan.mainMonitorGain);
    this.cueMonitorGainNode.gain.setValue(plan.cueGain);
    for (const track of V2_CHANNELS) {
      const gain = this.cueGains.get(track);
      if (gain) gain.gain.setValue(plan.cueTracks[track] ?? 1);
    }
  }

  /**
   * Verarbeitet den Graphen und liefert Main/Cue/Monitor-Blöcke. Liefert jedes
   * Mal DASSELBE Ergebnisobjekt (nur die Felder werden gesetzt); die Puffer
   * sind die festen Port-Puffer der Nodes und gelten bis zum nächsten Render.
   */
  render(ctx: IProcessingContext): V2MonitorRenderResult {
    this.syncCuePdc(ctx.sampleRate, ctx.currentTime);
    this.graph.process(ctx);
    const result = this.renderResult;
    // AUDIO-P0-004: `main` ist der Post-Processing-Master (nach Mastering/Limiter).
    result.main = this.masterMastering.outputs[0].buffer ?? this.mainBus.outputs[0].buffer;
    result.cue = this.cueBus.outputs[0].buffer;
    result.monitor = this.monitorBus.outputs[0].buffer;
    // TODO G7: Kopfhörer = Cue nach PDC (phasengleich zu Main) × Main nach A/B-Stufe.
    const length = result.monitor?.[0]?.length ?? ctx.bufferSize;
    result.headphone = this.headphoneMixer.render(this.cuePdc.outputs[0].buffer, this.masterCompare.outputs[0].buffer, length);
    return result;
  }

  /**
   * Latenz des MAIN-Wegs in Samples (= echter Lookahead des MasteringNode
   * plus – DSP-P1-OVS-001 – die Oversampling-Latenz des DSP-Saettigers, wenn
   * er laeuft). Der Cue-Weg zum Monitor ist um denselben Betrag kompensiert.
   */
  get mainLatencySamples(): number {
    return this.masterMastering.lookaheadSamples + this.masterDsp.latencySamples + this.dspSuite.latencySamples + this.masterSuite.latencySamples;
  }

  /**
   * Hält die Cue-PDC auf Lookahead + Saettiger-Oversampling der aktuellen
   * Sample-Rate (der MasteringNode stellt sich im selben Block um). Im
   * eingeschwungenen Zustand ein reiner Zahlenvergleich; innerhalb der
   * reservierten Kapazität ändert `setDelayFrames` nur den Lese-Abstand.
   */
  private syncCuePdc(sampleRate: number, time = 0): void {
    this.masterCompare.setDelayFrames(masteringLookaheadSamples(sampleRate) + this.masterSuite.latencySamples);
    this.cuePdc.setDelayFrames(masteringLookaheadSamples(sampleRate) + this.masterDsp.latencySamplesAt(time)
      + this.dspSuite.latencySamples + this.masterSuite.latencySamples);
  }

  /** TODO G7: Kopfhörerblock des letzten `render()` (`null` vor dem ersten Render). */
  get headphoneOutput(): Float32Array[] | null {
    return this.renderResult.headphone;
  }

  /** Main des letzten `render()` hinter der Master-Kette (`null` vor dem ersten Render). */
  get mainOutput(): Float32Array[] | null {
    return this.renderResult.main;
  }

  /** Kompatibler Ein-Ausgangs-Render für V2SinkEngine: lokaler Monitor-Ausgang. */
  renderMonitor(ctx: IProcessingContext): Float32Array[] | null {
    return this.render(ctx).monitor;
  }

  /** Nur den MAIN-Bus rendern (z. B. Master-Stream / Offline-Bounce). */
  renderMain(ctx: IProcessingContext): Float32Array[] | null {
    this.syncCuePdc(ctx.sampleRate, ctx.currentTime);
    this.graph.process(ctx);
    // AUDIO-P0-004: MAIN nach der kompletten Master-Processing-Kette liefern.
    return this.masterMastering.outputs[0].buffer ?? this.mainBus.outputs[0].buffer;
  }

  /** Nur den Cue-Bus rendern (Diagnose/Tests). */
  renderCue(ctx: IProcessingContext): Float32Array[] | null {
    this.syncCuePdc(ctx.sampleRate, ctx.currentTime);
    this.graph.process(ctx);
    return this.cueBus.outputs[0].buffer;
  }

  reset(): void {
    this.graph.reset();
    // AUDIO-P0-004: Bypass-Defaults nach node.reset() wiederherstellen.
    this.masterDsp.cutoff.setValue(20000);
    this.masterDsp.depth.setValue(0);
    this.masterDsp.drive.setValue(0);
    // FEAT-P3-002: optionale Bausteine zurücksetzen und wieder ausschalten.
    this.masterModMatrix.reset();
    this.masterModMatrix.setEnabled(false);
    this.masterReverb.reset();
    this.masterReverb.setEnabled(false);
    this.masterFx.wet.setValue(0);
    this.masterDynamics.setEnabled(false);
    this.routingPlan = defaultMonitorPlan('MON1');
    this.headphoneMixer.setTarget(null);
    this.mainMonitorGainNode.gain.setValue(this.routingPlan.mainMonitorGain);
    this.cueMonitorGainNode.gain.setValue(this.routingPlan.cueGain);
    for (const track of V2_CHANNELS) {
      this.cueGains.get(track)?.gain.setValue(this.routingPlan.cueTracks[track] ?? 1);
    }
  }
}
