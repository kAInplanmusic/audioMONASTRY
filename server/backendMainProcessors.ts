import { EffectNode, ParametricEqNode } from '../src/core/audio/nodes/processingNodes';
import { AudioPort } from '../src/core/audio/AudioGraph';
import type { IProcessingContext } from '../src/core/audio/types';
import { MasteringDynamics } from '../src/core/dsp/masteringDynamics';
import { BACKEND_MAIN_LIMITER_DEFAULTS, backendMainLimiterSettings, configureBackendMainLimiter } from '../src/core/dsp/backendMainLimiter';
import { BackendMainGainRamp, backendMainMasterGain, mainOutputGain } from '../src/core/dsp/backendMainMasterGain';
import { MainLoudnessStage, mainLoudnessTarget } from '../src/core/dsp/loudnessFollow';
import { MasterToneStage, masterToneSettings } from '../src/core/dsp/masterTone';
import { MasterSuiteStage, type SuiteReport } from '../src/core/dsp/masterSuite';
import { DSP_MAX_FILTERS, masterEqOverrides } from '../src/core/dsp/masterSuiteSettings';
import { toDb } from '../src/core/dsp/dynamicsMath';
import { djFilterSetting } from '../src/core/dsp/djChannelFilter';
import { panGainLeft, panGainRight } from '../src/core/mixer/panLaw';
import { BUILD_UP_FX, BUILD_UP_REVERB, buildMacroActive, filterMacro, fxMacroWet, MacroLatch } from '../src/core/mixer/macroCurves';
import { EFFECT_SEND_PARAMS } from '../src/core/audio/nodes/fxSendReturnNode';
import { HqReverbNode } from '../src/core/audio/nodes/optionalDspNodes';
import { SmoothedSwitchFilter } from '../src/core/dsp/smoothedSwitchFilter';
import { SourceDspStage, sourceDspTargeted } from '../src/core/dsp/sourceDsp';
import { DeskChannelEq, deskMasterLevel } from '../src/core/mixer/deskChannel';
import { EQ_BANDS, EQ_BAND_COUNT, EQ_DEFAULT_SLOPE, eqEffectivePreampDb, resolveEqDesign, sanitizeEqBandShapes, sanitizeEqChannelModes, type EqBandType, type EqChannelMode } from '../shared/eqBands';

export type ProcessorPlugin = 'eq' | 'dsp' | 'effect' | 'spatial' | 'mixer' | 'master';
export interface ProcessorConfig { active: boolean; parameters: Record<string, unknown>; epoch: string | number }
export type ProcessorSnapshot = Partial<Record<ProcessorPlugin, ProcessorConfig>>;
export type MainProcessorSnapshot = ProcessorSnapshot;
type Node = ParametricEqNode | EffectNode | HqReverbNode;
type Stereo = [Float32Array, Float32Array];
export interface ProcessorStageReport { active: boolean; inputEnergy: number; outputEnergy: number; returnEnergy?: number }
export interface ProcessorReport { stages: Record<ProcessorPlugin, ProcessorStageReport>; sourceIds: string[];
  /** Größte Pegelreduktion im Block: `gainReductionDb` = Limiter, `compressorDb` = Kompressorstufe davor. */
  limiter?: { active: boolean; gainReductionDb: number; compressorDb: number; ceilingDb: number; truePeakDb?: number };
  /** masterMONK „Lautheit angleichen“: aktueller Gain vor dem Limiter in dB (0 = aus). */
  makeupDb: number;
  /** Größte Pegelreduktion der Mastering-Ketten im Block (masterMONK, dspMONK). */
  suites: { master: Readonly<SuiteReport>; dsp: Readonly<SuiteReport> } }

/** R20: True-Peak Lookahead Limiter parameters (TODO 3.5: eine Quelle, `src/core/dsp/backendMainLimiter.ts`). */
export const LIMITER_DEFAULTS = Object.freeze({
  ceilingDb: BACKEND_MAIN_LIMITER_DEFAULTS.ceilingDb,
  releaseSec: BACKEND_MAIN_LIMITER_DEFAULTS.releaseSec,
  truePeak: BACKEND_MAIN_LIMITER_DEFAULTS.truePeak,
});
/** Abtastraster der gemeldeten Pegelreduktion (Frames). */
const GR_STEP = 64;
const energy = (channels: [Float32Array | Float64Array, Float32Array | Float64Array]): number => { let sum = 0; for (let ch = 0; ch < 2; ch++) { const channel = channels[ch]; for (let i = 0; i < channel.length; i++) { const value = channel[i]; sum += value * value; } } return sum; };
const blockEnergy = (samples: Float32Array): number => { let sum = 0; for (let i = 0; i < samples.length; i++) { const value = samples[i]; sum += value * value; } return sum; };

const number = (value: unknown, fallback: number, min: number, max: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;

/** eqMONK: 10 Bänder auf der fertigen Summe (SSOT `shared/eqBands.ts`), Werte aus den serverseitigen Session-Settings. */
const MASTER_EQ_SPECS = EQ_BANDS.map((band, index) => ({ id: `b${index}`, type: band.type, freq: band.freq, q: band.q }));
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const stereo = (length: number): Stereo => [new Float32Array(length), new Float32Array(length)];

/**
 * P1 classification: EQ and the spatial matrix are linear for fixed settings;
 * DSP can be nonlinear (envelope/drive), and EffectNode includes quantization,
 * feedback and modulation. Process each send bus once: F(sum sends) - sum sends.
 * The subtraction uses the exact aligned input block, so both dry and return
 * paths have zero additional sample offset; intentional effect delays remain.
 */
export class BackendMainProcessors {
  private readonly perSource = new Map<string, { dsp: SourceDspStage; filter: SmoothedSwitchFilter; deskEq: DeskChannelEq }>();
  /** TODO 2.1: Makro 1 (mixerMONK) als Tief-/Hochpass auf der Backend-Summe. */
  private readonly masterFilter: SmoothedSwitchFilter;
  private effect = new EffectNode('backend-effect');
  /** TODO 2.1: Makro 2/3 des mixerMONK, zuletzt angewendete Werte (FX LOCK friert ein; NaN = kein Pult). */
  private readonly fxMacroLatch = new MacroLatch('fx');
  private readonly buildMacroLatch = new MacroLatch('build');
  /** Makro 3: dieselbe Build-up-Kette wie der lokale Monitor (HQ-Hall → Effekt), vorab angelegt. */
  private readonly buildReverb = new HqReverbNode('backend-build-reverb');
  private readonly buildFx = new EffectNode('backend-build-fx');
  private buildBus: Stereo = stereo(0);
  private masterEq = new ParametricEqNode('backend-master-eq', MASTER_EQ_SPECS);
  private masterEqBus: Stereo = stereo(0);
  /** TODO 2.4 C2: Typ/Steilheit/Gain je Band aus eqMONK (`eq.parameters.main`), vorab angelegt. */
  private readonly mainEqGains = new Float64Array(EQ_BAND_COUNT);
  private readonly masterEqTypes: EqBandType[] = EQ_BANDS.map((b) => b.type);
  private readonly masterEqSlopes = new Int32Array(EQ_BAND_COUNT).fill(EQ_DEFAULT_SLOPE);
  /** TODO 2.4 C3: Kanalmodus je Band (eqMONK `channels`). */
  private readonly masterEqChannels: EqChannelMode[] = EQ_BANDS.map(() => 'stereo');
  /** Last applied (active, epoch) per processor; a change re-creates the stateful nodes. */
  private readonly signatures = new Map<ProcessorPlugin, { active: boolean; epoch: string | number | null }>();
  private frames = 0;
  private scratchLength = -1;
  private dry: [Float64Array, Float64Array] = [new Float64Array(0), new Float64Array(0)];
  private effectBus: Stereo = stereo(0);
  private spatialBus: Stereo = stereo(0);
  private readonly sourceScratch = new Map<string, Stereo>();
  private readonly rampScratch = new Map<string, Float32Array>();
  private readonly runScratch = new WeakMap<Node, { port: AudioPort; ctx: IProcessingContext }>();
  private readonly lastConfigs = new Map<ProcessorPlugin, ProcessorConfig>();
  private readonly ramps = new Map<string, { value: number; target: number; remaining: number }>();
  private ramp(key: string, target: number, length: number): Float32Array {
    let state = this.ramps.get(key);
    if (!state) { state = { value: target, target, remaining: 0 }; this.ramps.set(key, state); }
    if (state.target !== target) { state.target = target; state.remaining = Math.max(1, Math.round(this.sampleRate * 0.005)); }
    let result = this.rampScratch.get(key);
    if (!result || result.length !== length) { result = new Float32Array(length); this.rampScratch.set(key, result); }
    for (let i = 0; i < length; i++) {
      if (state.remaining > 0) { state.value += (state.target - state.value) / state.remaining; state.remaining--; }
      result[i] = state.value;
    }
    return result;
  }
  /** Betreiber 2026-12-29: Mastering-Ketten von dspMONK (freie Filter + Limiter) und masterMONK (15-Band-EQ). */
  private readonly dspSuite: MasterSuiteStage;
  private readonly masterSuite: MasterSuiteStage;
  lastReport: ProcessorReport;
  /** R18: Master-Stufe (Kompressor + True-Peak-Lookahead-Limiter), standardmäßig an. */
  private limiter: MasteringDynamics;
  /** R18: Scratch buffers for limiter (avoids allocations in process loop). */
  private limiterScratch: [Float32Array, Float32Array] = [new Float32Array(0), new Float32Array(0)];
  /** TODO 3.5 (d): Limiter lief schon einmal → Stufe bleibt (aus = reine Lookahead-Verzögerung). */
  private limiterEngaged = false;
  /** TODO 3.5 Lücke 4: Master-Gain-Rampe (gemeinsames Modul mit dem Monitor). */
  private readonly masterGainRamp = new BackendMainGainRamp();
  private masterGainScratch: Float32Array = new Float32Array(0);
  /** masterMONK „Lautheit angleichen“ (Opt-in): misst nach dem EQ, wirkt im Master-Gain vor dem Limiter. */
  private readonly loudness: MainLoudnessStage;
  private readonly masterTone: MasterToneStage;
  /** R20: Pre-allocated output buffer for allocation-free processing. */
  private outputBuffer: Float32Array = new Float32Array(0);

  constructor(private readonly sampleRate: number) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError('Invalid sample rate');
    this.masterFilter = new SmoothedSwitchFilter(sampleRate);
    this.loudness = new MainLoudnessStage(sampleRate);
    this.masterTone = new MasterToneStage(sampleRate);
    this.dspSuite = new MasterSuiteStage(sampleRate, 2, DSP_MAX_FILTERS);
    this.masterSuite = new MasterSuiteStage(sampleRate);
    this.lastReport = {
      stages: Object.fromEntries(['eq', 'dsp', 'effect', 'spatial', 'mixer', 'master'].map(id => [id, { active: false, inputEnergy: 0, outputEnergy: 0 }])) as Record<ProcessorPlugin, ProcessorStageReport>,
      sourceIds: [], makeupDb: 0, suites: { master: this.masterSuite.report, dsp: this.dspSuite.report } };
    // Betreiber 2026-12-15: Limiter standardmäßig an – vorab anlegen (keine Allokation im ersten Block).
    this.limiter = new MasteringDynamics(sampleRate, 2, { truePeak: BACKEND_MAIN_LIMITER_DEFAULTS.truePeak });
  }

  /**
   * Clear every source-dependent and shared stateful DSP memory after a contributor revoke.
   * The audio transport withholds already-rendered blocks until this runs in the worker thread.
   */
  resetAfterSourceRevocation(): void {
    this.perSource.clear();
    this.sourceScratch.clear();
    this.rampScratch.clear();
    this.ramps.clear();
    this.masterFilter.reset();
    this.effect.reset();
    this.buildFx.reset();
    this.buildReverb.reset();
    this.masterEq.reset();
    this.limiter.reset();
    this.fxMacroLatch.reset();
    this.buildMacroLatch.reset();
    this.masterGainRamp.reset();
    this.loudness.clearMeasurement();
    this.masterTone.clearFilters();
    this.dspSuite.clear();
    this.masterSuite.clear();
    this.masterEqBus = stereo(this.scratchLength > 0 ? this.scratchLength : 0);
  }

  process(sources: Map<string, Float32Array>, snapshot: ProcessorSnapshot, frames = 0): Float32Array {
    // R18: Limiter config - reads from master plugin parameters
    const masterConfig = snapshot.master ?? this.lastConfigs.get('master');
    // TODO 3.5: dieselbe Auswertung wie der Browser-Monitor (`backendMainLimiterSettings`).
    const limiterSettings = backendMainLimiterSettings(masterConfig?.active, masterConfig?.parameters);
    const limiterActive = limiterSettings.active;
    const ceilingDb = limiterSettings.ceilingDb;

    for (const plugin of ['eq', 'dsp', 'effect', 'spatial', 'mixer', 'master'] as const) {
      const config = snapshot[plugin];
      if (config) this.lastConfigs.set(plugin, config);
      const active = !!config?.active;
      // Same equivalence as the former JSON signature: non-finite numbers count as null.
      const rawEpoch = config?.epoch ?? null;
      const epoch = typeof rawEpoch === 'number' && !Number.isFinite(rawEpoch) ? null : rawEpoch;
      const previous = this.signatures.get(plugin);
      if (!previous || previous.active !== active || previous.epoch !== epoch) {
        if (plugin === 'effect') this.effect = new EffectNode('backend-effect');
        if (plugin === 'eq') this.masterEq = new ParametricEqNode('backend-master-eq', MASTER_EQ_SPECS);
        if (plugin === 'dsp') {
          for (const pair of this.perSource.values()) pair.dsp.renew();
        }
        if (previous) { previous.active = active; previous.epoch = epoch; } else this.signatures.set(plugin, { active, epoch });
      }
    }
    let length = 0;
    for (const samples of sources.values()) {
      if (samples.length % 2) throw new RangeError('Stereo blocks must contain complete frames');
      if (length && samples.length !== length) throw new RangeError('Source blocks must be aligned');
      length = samples.length;
    }
    if (sources.size === 0) length = frames * 2;
    const stages = Object.fromEntries((['eq', 'dsp', 'effect', 'spatial', 'mixer', 'master'] as const).map(id => [id, { active: !!snapshot[id]?.active, inputEnergy: 0, outputEnergy: 0 }])) as Record<ProcessorPlugin, ProcessorStageReport>;
    const n = length / 2;
    // Float32 DSP blocks; double-precision accumulator preserves neutral PCM24 cancellation with headroom.
    if (this.scratchLength !== n) {
      this.scratchLength = n;
      this.dry = [new Float64Array(n), new Float64Array(n)];
      this.effectBus = stereo(n); this.spatialBus = stereo(n);
      this.sourceScratch.clear(); this.rampScratch.clear();
    }
    const dry = this.dry, effectBus = this.effectBus, spatialBus = this.spatialBus;
    dry[0].fill(0); dry[1].fill(0); effectBus[0].fill(0); effectBus[1].fill(0); spatialBus[0].fill(0); spatialBus[1].fill(0);
    const mixer = record(snapshot.mixer?.parameters.sources);
    // TODO 2.1: Makro 2/3 + FX LOCK (nur mit Mixer-Halter; `shouldApplyMacro` wie am lokalen Monitor).
    const desk = snapshot.mixer?.active ? snapshot.mixer.parameters : null;
    if (!desk) { this.fxMacroLatch.reset(); this.buildMacroLatch.reset(); } else {
      const lock = desk.fxLock === true;
      this.fxMacroLatch.update(number(desk.fxMacro, Number.NaN, 0, 1), lock);
      this.buildMacroLatch.update(number(desk.buildMacro, Number.NaN, 0, 1), lock);
    }
    // Makro 2 skaliert nur die Pult-Sends (`deskSend`); effectMONK-Return und andere Sends bleiben.
    const deskSendLevel = Number.isNaN(this.fxMacroLatch.applied) ? 0 : fxMacroWet(this.fxMacroLatch.applied);
    for (const [id, samples] of sources) {
      let pair = this.perSource.get(id);
      if (!pair) {
        pair = { dsp: new SourceDspStage(`backend-${id}`, this.sampleRate), filter: new SmoothedSwitchFilter(this.sampleRate), deskEq: new DeskChannelEq(this.sampleRate) };
        this.perSource.set(id, pair);
      }
      let channels = this.sourceScratch.get(id);
      if (!channels) { channels = stereo(n); this.sourceScratch.set(id, channels); }
      for (let i = 0; i < n; i++) { channels[0][i] = samples[2 * i]; channels[1][i] = samples[2 * i + 1]; }
      // Kein Per-Quelle-EQ (AGENTS.md #7, TODO 2.4 C2): eqMONK wirkt nur als Haupt-EQ auf der Summe.
      stages.dsp.inputEnergy += energy(channels);
      // TODO 3.5 (a): dspMONK je Quelle – dieselbe Stufe wie der lokale Monitor (`src/core/dsp/sourceDsp.ts`).
      const dsp = snapshot.dsp ?? this.lastConfigs.get('dsp');
      channels = pair.dsp.process(channels, n, snapshot.dsp?.active && sourceDspTargeted(snapshot.dsp.parameters, id) ? 1 : 0, dsp?.parameters, this.frames / this.sampleRate) as Stereo;
      stages.dsp.outputEnergy += energy(channels);
      stages.mixer.inputEnergy += energy(channels);
      const settings = snapshot.mixer?.active ? record(mixer[id]) : {};
      // DJ-Kanal-EQ Hi/Mid/Low (Betreiber 2026-12-15): vor Kanalfilter und Summe, also vor eqMONK;
      // dieselbe Klasse wie der lokale Monitor (`src/core/mixer/deskChannel.ts`), 0 dB = bitgleich.
      pair.deskEq.setGains(settings.low, settings.mid, settings.hi);
      pair.deskEq.process(channels, 2, n);
      // TODO 2.1: DJ-Kanalfilter (mixerMONK `filter`, -1..1) vor Fader/Pan, wie am lokalen Monitor.
      const djFilter = djFilterSetting(number(settings.filter, 0, -1, 1));
      pair.filter.process(channels[0], channels[1], n, djFilter.kind, djFilter.frequency);
      const gain = settings.mute === true ? 0 : number(settings.gain, 1, 0, 2);
      const pan = number(settings.pan, 0, -1, 1);
      const gains = this.ramp(`gain:${id}`, gain, n), pans = this.ramp(`pan:${id}`, pan, n);
      const fxs = this.ramp(`send:${id}`, Math.min(1, number(settings.sendEffect, 0, 0, 1) + number(settings.deskSend, 0, 0, 1) * deskSendLevel), n);
      // J4: Spatial-Send ebenfalls 5 ms gerampt (Automation in 10-Hz-Schritten).
      const spatial = this.ramp(`spatialSend:${id}`, number(settings.sendSpatial, 0, 0, 1), n);
      for (let i = 0; i < n; i++) {
        const l = channels[0][i] * gains[i] * panGainLeft(pans[i]), r = channels[1][i] * gains[i] * panGainRight(pans[i]);
        dry[0][i] += l; dry[1][i] += r;
        effectBus[0][i] += l * fxs[i]; effectBus[1][i] += r * fxs[i];
        spatialBus[0][i] += l * spatial[i]; spatialBus[1][i] += r * spatial[i];
      }
    }
    stages.mixer.outputEnergy = energy(dry);
    stages.effect.inputEnergy = energy(effectBus);
    stages.spatial.inputEnergy = energy(spatialBus);
    const effect = snapshot.effect ?? this.lastConfigs.get('effect');
    const effectWet = this.ramp('effect:active', snapshot.effect?.active ? 1 : 0, n);
    if (effect && (effect.active || effectWet.some(value => value > 0))) {
      const p = effect.parameters;
      for (const [name, fallback, min, max] of EFFECT_SEND_PARAMS) this.effect.getParameter(name)?.setValue(number(p[name], fallback, min, max));
      const out = this.run(this.effect, effectBus);
      stages.effect.outputEnergy = energy(out);
      let returned = 0;
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < n; i++) returned += (out[ch][i] - effectBus[ch][i]) ** 2;
      stages.effect.returnEnergy = returned;
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < n; i++) dry[ch][i] += (out[ch][i] - effectBus[ch][i]) * effectWet[i];
    }
    if (!effect?.active) stages.effect.outputEnergy = stages.effect.inputEnergy;
    const spatial = snapshot.spatial ?? this.lastConfigs.get('spatial');
    const spatialWet = this.ramp('spatial:active', snapshot.spatial?.active ? 1 : 0, n);
    if (spatial && (spatial.active || spatialWet.some(value => value > 0))) {
      // J4: Pan/Breite 5 ms gerampt (vorher Blockstufen).
      const pans = this.ramp('spatial:pan', number(spatial.parameters.pan, 0, -1, 1), n);
      const widths = this.ramp('spatial:width', number(spatial.parameters.width, 1, 0, 2), n);
      let outputEnergy = 0, returnEnergy = 0;
      for (let i = 0; i < n; i++) {
        const pan = pans[i], width = widths[i];
        const l = spatialBus[0][i], r = spatialBus[1][i], mid = (l + r) / 2, side = (l - r) * width / 2;
        const outL = (mid + side) * (pan > 0 ? 1 - pan : 1), outR = (mid - side) * (pan < 0 ? 1 + pan : 1);
        outputEnergy += outL * outL + outR * outR;
        returnEnergy += (outL - l) ** 2 + (outR - r) ** 2;
        dry[0][i] += (outL - l) * spatialWet[i];
        dry[1][i] += (outR - r) * spatialWet[i];
      }
      stages.spatial.outputEnergy = outputEnergy;
      stages.spatial.returnEnergy = returnEnergy;
    }
    if (!spatial?.active) stages.spatial.outputEnergy = stages.spatial.inputEnergy;
    // TODO 2.1: Makro 1 auf der Summe (Tiefpass 20 kHz→200 Hz / Hochpass 20 Hz→2 kHz), nur mit
    // Mixer-Halter; Totzone bzw. kein Halter = bitgleicher Bypass. FX LOCK sperrt Makro 1 nicht.
    const macro = filterMacro(snapshot.mixer?.active ? number(snapshot.mixer.parameters.masterFilter, 0, -1, 1) : 0);
    this.masterFilter.process(dry[0], dry[1], n, macro.kind, macro.kind === 'bypass' ? 0 : macro.cutoffHz);
    // Makro 3 (> 0,5): Build-up-Kette auf der Summe, über 5 ms eingeblendet; aus = bitgleicher Bypass.
    const buildWet = this.ramp('mixer:build', buildMacroActive(this.buildMacroLatch.applied) ? 1 : 0, n);
    if (buildWet[0] > 0 || buildWet[n - 1] > 0) {
      if (this.buildBus[0].length !== n) this.buildBus = stereo(n);
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < n; i++) this.buildBus[ch][i] = dry[ch][i];
      const r = BUILD_UP_REVERB, f = BUILD_UP_FX;
      this.buildReverb.setEnabled(true);
      this.buildReverb.mix.setValue(r.mix); this.buildReverb.decayS.setValue(r.decayS);
      this.buildReverb.damping.setValue(r.damping); this.buildReverb.sizeScale.setValue(r.sizeScale);
      this.buildFx.wet.setValue(f.wet); this.buildFx.feedback.setValue(f.feedback);
      this.buildFx.rate.setValue(f.rate); this.buildFx.depth.setValue(f.depth);
      const out = this.run(this.buildFx, this.run(this.buildReverb, this.buildBus));
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < n; i++) dry[ch][i] += (out[ch][i] - dry[ch][i]) * buildWet[i];
    }
    stages.master.inputEnergy = energy(dry);
    const master = snapshot.master;
    const p = master?.parameters ?? {};
    // TODO 2.4 C2 Rest: Haupt-EQ = eqMONK (`eq.parameters.main` aus den serverseitigen
    // Session-Settings, siehe backendMainProcessorControl). Zehn Bänder auf der fertigen
    // Summe vor Master-Gain und PCM24-Rundung; eqMONK OFF/Power aus = echter Bypass,
    // Wechsel rampen über fünf Millisekunden. masterMONK trägt keine EQ-Felder mehr.
    const eqConfig = snapshot.eq;
    const main = record(eqConfig?.parameters.main);
    const settings = Array.isArray(main.bands) ? main.bands : [];
    const qs = Array.isArray(main.qs) ? main.qs : [];
    const bandGains = this.mainEqGains;
    for (let i = 0; i < EQ_BAND_COUNT; i++) bandGains[i] = number(settings[i], 0, -24, 24);
    // TODO 2.4 C6: Sicherheitsstart wirkt als zusätzlicher Vorpegel (gerampt, wie Monitor).
    const preampDb = eqEffectivePreampDb(main.preampDb, main.safeStartDb);
    if (!sanitizeEqBandShapes(main.types, main.slopes, this.masterEqTypes, this.masterEqSlopes)) {
      sanitizeEqBandShapes(null, null, this.masterEqTypes, this.masterEqSlopes);
    }
    if (!sanitizeEqChannelModes(main.channels, this.masterEqChannels)) sanitizeEqChannelModes(null, this.masterEqChannels);
    let shaped = false, boosted = false;
    for (let i = 0; i < EQ_BAND_COUNT; i++) {
      if (this.masterEqTypes[i] !== EQ_BANDS[i].type || this.masterEqSlopes[i] !== EQ_DEFAULT_SLOPE
        || this.masterEqChannels[i] !== 'stereo') shaped = true;
      if (bandGains[i] !== 0) boosted = true;
    }
    // Betreiber 2026-12-29: masterMONK hat Vorrang – ist dessen 15-Band-EQ an, ist eqMONK umgangen.
    const eqEngaged = Boolean(eqConfig?.active) && main.power !== false && !masterEqOverrides(master?.active, p.suite) && (shaped || preampDb !== 0 || boosted);
    const eqWet = this.ramp('master:eq', eqEngaged ? 1 : 0, n);
    stages.eq.inputEnergy = energy(dry);
    if (eqWet[n - 1] > 0 || eqWet[0] > 0) {
      if (this.masterEqBus[0].length !== n) this.masterEqBus = stereo(n);
      for (let i = 0; i < n; i++) { this.masterEqBus[0][i] = dry[0][i]; this.masterEqBus[1][i] = dry[1][i]; }
      for (let index = 0; index < EQ_BAND_COUNT; index++) {
        this.masterEq.setBandShape(index, this.masterEqTypes[index], this.masterEqSlopes[index]);
        this.masterEq.setBandChannel(index, this.masterEqChannels[index]);
        this.masterEq.setBandQ(index, qs[index]);
        this.masterEq.setBandGain(`b${index}`, bandGains[index]);
      }
      this.masterEq.setPreampDb(preampDb);
      // TODO 2.4 C4: matched-Entwurf ist Standard; nur gespeichertes `design: 'rbj'` bleibt RBJ.
      this.masterEq.setMatchedDesign(resolveEqDesign(main.design) === 'matched');
      const eqOut = this.run(this.masterEq, this.masterEqBus);
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < n; i++) this.masterEqBus[ch][i] = dry[ch][i] + (eqOut[ch][i] - dry[ch][i]) * eqWet[i];
      for (let ch = 0; ch < 2; ch++) for (let i = 0; i < n; i++) dry[ch][i] = this.masterEqBus[ch][i];
    }
    stages.eq.outputEnergy = energy(dry);
    // TODO 3.5 Lücke 4: Master-Gain aus EINER Quelle (`backendMainMasterGain`), gleiche Rampe/Position wie Monitor.
    if (this.masterGainScratch.length !== n) this.masterGainScratch = new Float32Array(n);
    const masterGains = this.masterGainScratch;
    // TODO 3.5 (c): Pult-Master-Fader (nur mit Mixer-Halter) in derselben Stufe/Rampe.
    const deskLevel = snapshot.mixer?.active ? deskMasterLevel(snapshot.mixer.parameters.masterLevel) : 1;
    // dspMONK-Kette auf der Summe, danach masterMONK (Reihenfolge wie Export und Monitor); aus = bitgleich.
    this.dspSuite.clearReport(); this.masterSuite.clearReport();
    this.dspSuite.configure(Boolean(snapshot.dsp?.active), snapshot.dsp?.parameters.suite);
    this.dspSuite.process(dry, n);
    // masterMONK Input/Low Cut/Tilt: hinter eqMONK, vor Lautheitsmessung und Master-Gain; neutral = bitgleich.
    this.masterTone.process(dry, n, masterToneSettings(master?.active, p.rack));
    this.masterSuite.configure(Boolean(master?.active), p.suite);
    this.masterSuite.process(dry, n);
    this.masterGainRamp.fill(mainOutputGain(backendMainMasterGain(master?.active, p), deskLevel), this.sampleRate, masterGains, n);
    this.loudness.process(dry[0], dry[1], n, mainLoudnessTarget(master?.active, p), masterGains);
    if (this.outputBuffer.length !== length) this.outputBuffer = new Float32Array(length);
    const result = this.outputBuffer;
    for (let i = 0; i < n; i++) { result[2 * i] = dry[0][i] * masterGains[i]; result[2 * i + 1] = dry[1][i] * masterGains[i]; }
    stages.master.outputEnergy = blockEnergy(result);
    // R18: Apply limiter AFTER master gain, BEFORE PCM24 rounding
    let limiterGrDb = 0, compressorDb = 0;
    let truePeakDb: number | undefined;
    // TODO 3.5 (d): sobald der Limiter einmal lief, bleibt die Stufe im Weg. Ausgeschaltet ist sie
    // dann eine reine Verzögerung um den Lookahead (Ratio 1, Ceiling ∞, `configureBackendMainLimiter`)
    // wie im Monitor – vorher sprang Main beim Ausschalten um den Lookahead (Klick, PDC-Wechsel).
    // Eine Instanz, die nie einen aktiven Limiter hatte (beim Start gespeichert aus), bleibt ein
    // unverzögerter bitgleicher Bypass: die Stufe rechnet nur mit, damit ihre Verzögerungsleitung
    // beim ersten Einschalten gefüllt ist, und wird dann über 5 ms eingeblendet statt zu springen.
    if (limiterActive) this.limiterEngaged = true;
    const limiterBlend = this.ramp('master:limiter', this.limiterEngaged ? 1 : 0, n);
    if (n > 0) {
      if (this.limiter.truePeak !== limiterSettings.truePeak) {
        this.limiter = new MasteringDynamics(this.sampleRate, 2, { truePeak: limiterSettings.truePeak });
      }
      // TODO 3.5: Parametrierung aus der gemeinsamen Quelle (Schwelle = Ceiling − 0,5 dB,
      // Attack 10 ms, Release 50 ms); pro Block, damit Ceiling-Änderungen wirken.
      configureBackendMainLimiter(this.limiter, limiterSettings);
      // R20: Resize scratch buffers in-place to avoid allocations
      if (this.limiterScratch[0].length !== n) {
        this.limiterScratch[0] = new Float32Array(n);
        this.limiterScratch[1] = new Float32Array(n);
      }
      // Split stereo result into left/right channels using pre-allocated scratch
      for (let i = 0; i < n; i++) {
        this.limiterScratch[0][i] = result[2 * i];
        this.limiterScratch[1][i] = result[2 * i + 1];
      }
      const [left, right] = this.limiterScratch;
      for (let start = 0; start < n; start += GR_STEP) {
        this.limiter.process(this.limiterScratch, start, Math.min(n, start + GR_STEP));
        if (this.limiter.limiterGainReductionDb > limiterGrDb) limiterGrDb = this.limiter.limiterGainReductionDb;
        if (this.limiter.gainReductionDb > compressorDb) compressorDb = this.limiter.gainReductionDb;
      }
      for (let i = 0; i < n; i++) {
        const wet = limiterBlend[i];
        if (wet === 1) { result[2 * i] = left[i]; result[2 * i + 1] = right[i]; }
        else if (wet > 0) {
          result[2 * i] += (left[i] - result[2 * i]) * wet;
          result[2 * i + 1] += (right[i] - result[2 * i + 1]) * wet;
        }
      }
      if (limiterActive) {
        const tpVal = this.limiter.truePeakValue;
        truePeakDb = tpVal > 0 ? toDb(tpVal) : undefined;
      }
    }
    this.lastReport = { stages, sourceIds: [...sources.keys()], limiter: limiterActive ? { active: true, gainReductionDb: limiterGrDb, compressorDb, ceilingDb, truePeakDb } : undefined, makeupDb: this.loudness.makeupDb,
      suites: { master: this.masterSuite.report, dsp: this.dspSuite.report } };
    this.frames += n;
    return result;
  }

  private run(node: Node, channels: Stereo): Stereo {
    let scratch = this.runScratch.get(node);
    if (!scratch) {
      scratch = { port: new AudioPort(node, 'output', 'backend-input'), ctx: { sampleRate: this.sampleRate, bufferSize: channels[0].length, currentTime: 0, quantum: channels[0].length } };
      this.runScratch.set(node, scratch);
    }
    scratch.port.buffer = channels;
    node.inputs[0].connections[0] = scratch.port;
    if (scratch.ctx.bufferSize !== channels[0].length) scratch.ctx = { sampleRate: this.sampleRate, bufferSize: channels[0].length, currentTime: 0, quantum: channels[0].length };
    scratch.ctx.currentTime = this.frames / this.sampleRate;
    node.process(scratch.ctx);
    return node.outputs[0].buffer as Stereo;
  }
}
