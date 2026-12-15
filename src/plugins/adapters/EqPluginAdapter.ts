import type { PluginAudioBlock, PluginManifest, PluginParameterValue } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import {
  EQ_BAND_COUNT, EQ_BANDS, EQ_GAIN_MAX_DB, EQ_GAIN_MIN_DB, EQ_MAX_CASCADE, isEqBandType, sanitizeEqChannelMode, sanitizeEqPreampDb, sanitizeEqSlope,
  type EqBandType,
  EQ_DEFAULT_DESIGN, resolveEqDesign,
} from '../../../shared/eqBands';
import { clampEqFreq, EQ_CH_RIGHT, EQ_CH_STEREO, eqChannelCode, eqChannelIn, eqChannelOut, writeBandStagesStable } from '../../../shared/eqMath';

/** Parameternamen der 12 SSOT-Bänder: `gain0`…`gain11` (dB), `q0`…`q11`. */
export const EQ_GAIN_PARAMS: readonly string[] = Object.freeze(EQ_BANDS.map((_, i) => `gain${i}`));
export const EQ_Q_PARAMS: readonly string[] = Object.freeze(EQ_BANDS.map((_, i) => `q${i}`));
/** TODO 2.4 C2: Filtertyp `type0`…`type11` (eqMath-Typ) und Steilheit `slope0`…`slope11` (12/24/36/48). */
export const EQ_TYPE_PARAMS: readonly string[] = Object.freeze(EQ_BANDS.map((_, i) => `type${i}`));
export const EQ_SLOPE_PARAMS: readonly string[] = Object.freeze(EQ_BANDS.map((_, i) => `slope${i}`));
/** TODO 2.4 C3: Kanalmodus `channel0`…`channel11` (stereo/mid/side/left/right). */
export const EQ_CHANNEL_PARAMS: readonly string[] = Object.freeze(EQ_BANDS.map((_, i) => `channel${i}`));
/** TODO 2.4 B3: Vorpegel vor den Bändern (dB, −24…0), wie `master-eq-bands.preampDb`. */
export const EQ_PREAMP_PARAM = 'preamp';
/** TODO 2.4 C4: Entwurf der Glocken (`'matched'` = analog-genau, sonst RBJ), wie eqMONK `design`. */
export const EQ_DESIGN_PARAM = 'design';

/** Q-Grenzen wie im eqProcessor-Worklet (`configure`). */
const Q_MIN = 0.1;
const Q_MAX = 12;
/** Vorab angelegte Kanäle (Zustand); mehr Kanäle wachsen einmalig (wie im Worklet). */
const INITIAL_CHANNELS = 2;

/** eqMONK – Parametrischer EQ / Frequenzbearbeitung (kanonische ID `eq`). */
export class EqPluginAdapter extends BasePluginAdapter {
  public static readonly MANIFEST: PluginManifest = {
    id: 'eq',
    name: 'eqMONK',
    version: '1.0.0',
    kind: 'audio-processor',
    capabilities: ['audio-processor'],
    latencySamples: 0,
    tailSamples: 0,
  };

  constructor() {
    super(EqPluginAdapter.MANIFEST);
  }

  /** Koeffizienten je Band und Kaskadenstufe [b0, b1, b2, a1, a2] (shared/eqMath, wie Worklet). */
  private readonly coeffs: Float64Array[][] = EQ_BANDS.map(() =>
    Array.from({ length: EQ_MAX_CASCADE }, () => Float64Array.of(1, 0, 0, 0, 0)));
  /** DF2T-Zustand je Band und Stufe: z[2 * ch], z[2 * ch + 1] (alle 4 Stufen vorab). */
  private state2: Float64Array[][] = EQ_BANDS.map(() =>
    Array.from({ length: EQ_MAX_CASCADE }, () => new Float64Array(2 * INITIAL_CHANNELS)));
  /** Zuletzt gerechnete Gains/Q/Typ/Steilheit (Änderungserkennung, auch nach restore()). */
  private readonly curGain = new Float64Array(EQ_BAND_COUNT);
  private readonly curQ = new Float64Array(EQ_BAND_COUNT);
  private readonly curType: EqBandType[] = EQ_BANDS.map((b) => b.type);
  private readonly curSlope = new Int32Array(EQ_BAND_COUNT).fill(12);
  private readonly stages = new Uint8Array(EQ_BAND_COUNT).fill(1);
  /** TODO 2.4 C3: Kanalmodus-Code je Band (0 = Stereo) und Scratch für L/R. */
  private readonly curChannel = new Uint8Array(EQ_BAND_COUNT);
  private readonly pair = new Float64Array(2);
  private coeffSampleRate = 0;
  /** TODO 2.4 C4: zuletzt gerechneter Entwurf (true = matched). */
  private curMatched = EQ_DEFAULT_DESIGN === 'matched';
  /** TODO 2.4 B: Rechen-Scratch; instabile Sätze werden verworfen und gezählt. */
  private readonly coScratch: Float64Array[] = Array.from({ length: EQ_MAX_CASCADE }, () => new Float64Array(5));
  unstableRejected = 0;

  /**
   * 12-Band-Kette der SSOT (`shared/eqBands.ts`) mit denselben RBJ-Biquads
   * wie das eqProcessor-Worklet (`shared/eqMath.ts`, DF2T, Klemmung wie dort).
   * Parameter: `gain0`…`gain11` (dB), `q0`…`q11`, `type0`…`type11`, `slope0`…`slope11`
   * (TODO 2.4 C2), `power` (false = flach).
   * `preamp` (dB, ≤ 0) wirkt vor den Bändern.
   * Alle Gains 0 dB, Standardtypen und Vorpegel 0 dB oder `power` aus: Block bit-gleich durchgereicht.
   * Keine Allokation im Block (außer einmalig bei mehr als zwei Kanälen).
   */
  protected override onProcess(block: PluginAudioBlock): PluginAudioBlock {
    if (this.parameters['power'] === false) return block;
    const sr = block.sampleRate > 0 ? block.sampleRate : 48000;
    let active = false;
    let changed = sr !== this.coeffSampleRate;
    const matched = resolveEqDesign(this.parameters[EQ_DESIGN_PARAM]) === 'matched';
    if (matched !== this.curMatched) { this.curMatched = matched; changed = true; }
    for (let i = 0; i < EQ_BAND_COUNT; i++) {
      const g = this.clampValue(this.numberFromParameters(EQ_GAIN_PARAMS[i], 0), EQ_GAIN_MIN_DB, EQ_GAIN_MAX_DB);
      const rawQ = this.numberFromParameters(EQ_Q_PARAMS[i], EQ_BANDS[i].q);
      const q = this.clampValue(rawQ > 0 ? rawQ : EQ_BANDS[i].q, Q_MIN, Q_MAX);
      const rawType = this.parameters[EQ_TYPE_PARAMS[i]];
      const type: EqBandType = isEqBandType(rawType) ? rawType : EQ_BANDS[i].type;
      const slope = sanitizeEqSlope(this.parameters[EQ_SLOPE_PARAMS[i]]);
      const chCode = eqChannelCode(sanitizeEqChannelMode(this.parameters[EQ_CHANNEL_PARAMS[i]]));
      if (chCode !== this.curChannel[i]) {
        for (const z of this.state2[i]) z.fill(0);
        this.curChannel[i] = chCode;
      }
      // Gain ≠ 0 oder vom Standard abweichender Typ/Steilheit/Kanalmodus aktiviert die Kette.
      if (g !== 0 || type !== EQ_BANDS[i].type || slope !== 12 || chCode !== EQ_CH_STEREO) active = true;
      if (g !== this.curGain[i] || q !== this.curQ[i] || type !== this.curType[i] || slope !== this.curSlope[i]) {
        if (type !== this.curType[i] || slope !== this.curSlope[i]) {
          for (const z of this.state2[i]) z.fill(0);
        }
        changed = true;
        this.curGain[i] = g;
        this.curQ[i] = q;
        this.curType[i] = type;
        this.curSlope[i] = slope;
      }
    }
    const preampDb = sanitizeEqPreampDb(this.parameters[EQ_PREAMP_PARAM]);
    const preamp = preampDb !== 0 ? Math.pow(10, preampDb / 20) : 1;
    if (!active) {
      if (preamp === 1) return block;
      for (let c = 0; c < block.channels.length; c++) {
        const channel = block.channels[c];
        for (let n = 0; n < channel.length; n++) channel[n] *= preamp;
      }
      return block;
    }
    if (changed) {
      this.coeffSampleRate = sr;
      for (let i = 0; i < EQ_BAND_COUNT; i++) {
        const band = EQ_BANDS[i];
        // TODO 2.4 B: instabile Sätze verwerfen, letzter stabiler Satz bleibt.
        const n = writeBandStagesStable(this.curType[i], clampEqFreq(band.freq, sr), this.curGain[i], this.curQ[i],
          this.curSlope[i], sr, this.coeffs[i], this.coScratch, this.curMatched);
        if (n < 0) this.unstableRejected++;
        else this.stages[i] = n;
      }
    }
    const channels = block.channels.length;
    if (this.state2[0][0].length < 2 * channels) {
      this.state2 = this.state2.map((stages) => stages.map((z) => {
        const grown = new Float64Array(2 * channels);
        grown.set(z);
        return grown;
      }));
    }
    // TODO 2.4 C3: L/R paarweise, sobald ein Band nicht Stereo ist (shared/eqMath);
    // sonst der bisherige Pfad (Stereo bit-identisch).
    let paired = false;
    if (channels >= 2) for (let b = 0; b < EQ_BAND_COUNT; b++) if (this.curChannel[b] !== EQ_CH_STEREO) { paired = true; break; }
    if (paired) this.processPair(block.channels[0], block.channels[1], preamp);
    for (let c = paired ? 2 : 0; c < channels; c++) {
      const channel = block.channels[c];
      const k = 2 * c;
      for (let n = 0; n < channel.length; n++) {
        let s = preamp === 1 ? channel[n] : channel[n] * preamp;
        for (let b = 0; b < EQ_BAND_COUNT; b++) {
          if (paired && this.curChannel[b] !== EQ_CH_STEREO) continue;
          const nStages = this.stages[b];
          for (let st = 0; st < nStages; st++) {
            const co = this.coeffs[b][st];
            const z = this.state2[b][st];
            const y = co[0] * s + z[k];
            const z0 = co[1] * s - co[3] * y + z[k + 1];
            const z1 = co[2] * s - co[4] * y;
            z[k] = Number.isFinite(z0) ? (Math.abs(z0) < 1e-20 ? 0 : z0) : 0;
            z[k + 1] = Number.isFinite(z1) ? (Math.abs(z1) < 1e-20 ? 0 : z1) : 0;
            s = y;
          }
        }
        channel[n] = Number.isFinite(s) ? s : 0;
      }
    }
    return block;
  }

  /** Eine DF2T-Stufe (identisch zur Kanalschleife in `onProcess`). */
  private static df2t(co: Float64Array, z: Float64Array, k: number, s: number): number {
    const y = co[0] * s + z[k];
    const z0 = co[1] * s - co[3] * y + z[k + 1];
    const z1 = co[2] * s - co[4] * y;
    z[k] = Number.isFinite(z0) ? (Math.abs(z0) < 1e-20 ? 0 : z0) : 0;
    z[k + 1] = Number.isFinite(z1) ? (Math.abs(z1) < 1e-20 ? 0 : z1) : 0;
    return y;
  }

  /** TODO 2.4 C3: Kanäle 0/1 paarweise (Mid/Side/Links/Rechts je Band). Allokationsfrei. */
  private processPair(left: Float32Array, right: Float32Array, preamp: number): void {
    const len = Math.min(left.length, right.length);
    const pair = this.pair;
    for (let n = 0; n < len; n++) {
      let l = preamp === 1 ? left[n] : left[n] * preamp;
      let r = preamp === 1 ? right[n] : right[n] * preamp;
      for (let b = 0; b < EQ_BAND_COUNT; b++) {
        const nStages = this.stages[b];
        const code = this.curChannel[b];
        if (code === EQ_CH_STEREO) {
          for (let st = 0; st < nStages; st++) l = EqPluginAdapter.df2t(this.coeffs[b][st], this.state2[b][st], 0, l);
          for (let st = 0; st < nStages; st++) r = EqPluginAdapter.df2t(this.coeffs[b][st], this.state2[b][st], 2, r);
        } else {
          const k = code === EQ_CH_RIGHT ? 2 : 0;
          let x = eqChannelIn(code, l, r);
          for (let st = 0; st < nStages; st++) x = EqPluginAdapter.df2t(this.coeffs[b][st], this.state2[b][st], k, x);
          eqChannelOut(code, l, r, x, pair);
          l = pair[0];
          r = pair[1];
        }
      }
      left[n] = Number.isFinite(l) ? l : 0;
      right[n] = Number.isFinite(r) ? r : 0;
    }
  }

  protected override onParameter(parameter: PluginParameterValue): void {
    // Online-Pfad: alle 12 Bänder an die Engine (12-Band-Protokoll).
    if (!EQ_GAIN_PARAMS.includes(parameter.name) && !EQ_Q_PARAMS.includes(parameter.name) && parameter.name !== 'power'
      && parameter.name !== EQ_PREAMP_PARAM && parameter.name !== EQ_DESIGN_PARAM && !EQ_TYPE_PARAMS.includes(parameter.name)
      && !EQ_SLOPE_PARAMS.includes(parameter.name) && !EQ_CHANNEL_PARAMS.includes(parameter.name)) return;
    const on = this.parameters['power'] !== false;
    const bands = EQ_BANDS.map((d, i) => ({
      freq: d.freq,
      gain: on ? this.clampValue(this.numberFromParameters(EQ_GAIN_PARAMS[i], 0), EQ_GAIN_MIN_DB, EQ_GAIN_MAX_DB) : 0,
      q: this.numberFromParameters(EQ_Q_PARAMS[i], d.q),
      type: d.type,
    }));
    // TODO 2.4 C2: Typ/Steilheit je Band (Bypass = SSOT-Standard, flach).
    const types = EQ_BANDS.map((d, i) => {
      const t = this.parameters[EQ_TYPE_PARAMS[i]];
      return on && isEqBandType(t) ? t : d.type;
    });
    const slopes = EQ_BANDS.map((_d, i) => (on ? sanitizeEqSlope(this.parameters[EQ_SLOPE_PARAMS[i]]) : 12));
    // TODO 2.4 C3: Kanalmodus je Band (Bypass = Stereo).
    const channels = EQ_BANDS.map((_d, i) => (on ? sanitizeEqChannelMode(this.parameters[EQ_CHANNEL_PARAMS[i]]) : 'stereo'));
    this.audio.updateToneShiftEQ({ bands, preampDb: on ? sanitizeEqPreampDb(this.parameters[EQ_PREAMP_PARAM]) : 0, types, slopes, channels,
      design: resolveEqDesign(this.parameters[EQ_DESIGN_PARAM]) });
  }

  protected override async onCommand(command: {
    name: string;
    payload?: Record<string, unknown>;
  }): Promise<unknown> {
    if (command.name === 'automate') {
      this.audio.automateEqBandGain(
        Number(command.payload?.band ?? 2),
        Number(command.payload?.gain ?? 6),
        Number(command.payload?.ramp ?? 0.5),
      );
      return { ok: true };
    }
    return super.onCommand(command);
  }
}
