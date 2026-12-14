import type { PluginAudioBlock, PluginManifest, PluginParameterValue } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import { EQ_BAND_COUNT, EQ_BANDS, EQ_GAIN_MAX_DB, EQ_GAIN_MIN_DB, sanitizeEqPreampDb } from '../../../shared/eqBands';
import { clampEqFreq, writeBiquadCoefficients } from '../../../shared/eqMath';

/** Parameternamen der 12 SSOT-Bänder: `gain0`…`gain11` (dB), `q0`…`q11`. */
export const EQ_GAIN_PARAMS: readonly string[] = Object.freeze(EQ_BANDS.map((_, i) => `gain${i}`));
export const EQ_Q_PARAMS: readonly string[] = Object.freeze(EQ_BANDS.map((_, i) => `q${i}`));
/** TODO 2.4 B3: Vorpegel vor den Bändern (dB, −24…0), wie `master-eq-bands.preampDb`. */
export const EQ_PREAMP_PARAM = 'preamp';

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

  /** Koeffizienten je Band [b0, b1, b2, a1, a2] (shared/eqMath, wie Worklet). */
  private readonly coeffs: Float64Array[] = EQ_BANDS.map(() => Float64Array.of(1, 0, 0, 0, 0));
  /** DF2T-Zustand je Band: z[2 * ch], z[2 * ch + 1]. */
  private state2: Float64Array[] = EQ_BANDS.map(() => new Float64Array(2 * INITIAL_CHANNELS));
  /** Zuletzt gerechnete Gains/Q (Änderungserkennung, auch nach restore()). */
  private readonly curGain = new Float64Array(EQ_BAND_COUNT);
  private readonly curQ = new Float64Array(EQ_BAND_COUNT);
  private coeffSampleRate = 0;

  /**
   * 12-Band-Kette der SSOT (`shared/eqBands.ts`) mit denselben RBJ-Biquads
   * wie das eqProcessor-Worklet (`shared/eqMath.ts`, DF2T, Klemmung wie dort).
   * Parameter: `gain0`…`gain11` (dB), `q0`…`q11`, `power` (false = flach).
   * `preamp` (dB, ≤ 0) wirkt vor den Bändern.
   * Alle Gains 0 dB und Vorpegel 0 dB oder `power` aus: Block bit-gleich durchgereicht.
   * Keine Allokation im Block (außer einmalig bei mehr als zwei Kanälen).
   */
  protected override onProcess(block: PluginAudioBlock): PluginAudioBlock {
    if (this.parameters['power'] === false) return block;
    const sr = block.sampleRate > 0 ? block.sampleRate : 48000;
    let active = false;
    let changed = sr !== this.coeffSampleRate;
    for (let i = 0; i < EQ_BAND_COUNT; i++) {
      const g = this.clampValue(this.numberFromParameters(EQ_GAIN_PARAMS[i], 0), EQ_GAIN_MIN_DB, EQ_GAIN_MAX_DB);
      const rawQ = this.numberFromParameters(EQ_Q_PARAMS[i], EQ_BANDS[i].q);
      const q = this.clampValue(rawQ > 0 ? rawQ : EQ_BANDS[i].q, Q_MIN, Q_MAX);
      if (g !== 0) active = true;
      if (g !== this.curGain[i] || q !== this.curQ[i]) {
        changed = true;
        this.curGain[i] = g;
        this.curQ[i] = q;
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
        writeBiquadCoefficients(band.type, clampEqFreq(band.freq, sr), this.curGain[i], this.curQ[i], sr, this.coeffs[i]);
      }
    }
    const channels = block.channels.length;
    if (this.state2[0].length < 2 * channels) {
      this.state2 = this.state2.map((z) => {
        const grown = new Float64Array(2 * channels);
        grown.set(z);
        return grown;
      });
    }
    for (let c = 0; c < channels; c++) {
      const channel = block.channels[c];
      const k = 2 * c;
      for (let n = 0; n < channel.length; n++) {
        let s = preamp === 1 ? channel[n] : channel[n] * preamp;
        for (let b = 0; b < EQ_BAND_COUNT; b++) {
          const co = this.coeffs[b];
          const z = this.state2[b];
          const y = co[0] * s + z[k];
          const z0 = co[1] * s - co[3] * y + z[k + 1];
          const z1 = co[2] * s - co[4] * y;
          z[k] = Number.isFinite(z0) ? (Math.abs(z0) < 1e-20 ? 0 : z0) : 0;
          z[k + 1] = Number.isFinite(z1) ? (Math.abs(z1) < 1e-20 ? 0 : z1) : 0;
          s = y;
        }
        channel[n] = Number.isFinite(s) ? s : 0;
      }
    }
    return block;
  }

  protected override onParameter(parameter: PluginParameterValue): void {
    // Online-Pfad: alle 12 Bänder an die Engine (12-Band-Protokoll).
    if (!EQ_GAIN_PARAMS.includes(parameter.name) && !EQ_Q_PARAMS.includes(parameter.name) && parameter.name !== 'power'
      && parameter.name !== EQ_PREAMP_PARAM) return;
    const on = this.parameters['power'] !== false;
    const bands = EQ_BANDS.map((d, i) => ({
      freq: d.freq,
      gain: on ? this.clampValue(this.numberFromParameters(EQ_GAIN_PARAMS[i], 0), EQ_GAIN_MIN_DB, EQ_GAIN_MAX_DB) : 0,
      q: this.numberFromParameters(EQ_Q_PARAMS[i], d.q),
      type: d.type,
    }));
    this.audio.updateToneShiftEQ({ bands, preampDb: on ? sanitizeEqPreampDb(this.parameters[EQ_PREAMP_PARAM]) : 0 });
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
