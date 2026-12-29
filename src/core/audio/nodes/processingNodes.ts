/**
 * audioMONASTRY · V2 Processing Nodes (Phase 5 – DSP/Effekt/Mastering)
 * ====================================================================
 * Backend-unabhängige IAudioNode-Implementierungen für den V2-AudioGraph:
 *
 *   ParametricEqNode    – Band-EQ (alle eqMath-Typen, Cuts als Kaskade bis 48 dB/Okt.)
 *   DspFilterNode       – dynamisches Lowpass + Soft-Clipper (DSP-Engine)
 *   EffectNode          – Reverb/Delay/Chorus/Bitcrusher (Effekt-Engine)
 *   DynamicsNode        – Soft-Knee-Kompressor (Dynamics-Insert)
 *   MasteringNode       – Kompressor (Attack/Release) + Lookahead-True-Peak-Limiter
 *
 * Alle Nodes sind deterministisch, ohne WebAudio-/Worklet-API und besitzen
 * `AudioParameter`-Objekte, die über `getParameter(paramId)` automatisierbar
 * sind (siehe `src/core/audio/state/v2NodeAutomation.ts`).
 */
import { AudioParameter } from '../AudioGraph';
import { BaseNode } from './basicNodes';
// Gemeinsamer Dynamics-Rechenkern (auch das Worklet dynamicsProcessor nutzt ihn).
import {
  compressorCurveDb,
  fromDb,
  smoothingCoefficient,
  toDb,
} from '../../dsp/dynamicsMath';
import {
  MASTERING_DEFAULTS,
  MasteringDynamics,
  type MasteringDynamicsOptions,
} from '../../dsp/masteringDynamics';
import { configureBackendMainLimiter, type BackendMainLimiterSettings } from '../../dsp/backendMainLimiter';
import {
  DEFAULT_SATURATOR_OVERSAMPLING,
  Oversampler,
  TanhDriveShaper,
  normalizeOversamplingFactor,
  type OversamplingFactor,
} from '../../dsp/oversampling';
import { clampEqFreq, clampEqGain, clampEqQ, clampShelfSlope, cutStageQ, EQ_CH_RIGHT, EQ_CH_STEREO, eqChannelCode, eqChannelIn, eqChannelOut, isStableBiquad, writeBiquadCoefficients, type BiquadFilterType } from '../../../../shared/eqMath';
import { EQ_DEFAULT_DESIGN, EQ_MAX_CASCADE, eqStageCount, eqTypeUsesGain, isEqBandType, sanitizeEqChannelMode, sanitizeEqSlope, type EqBandType, type EqChannelMode } from '../../../../shared/eqBands';
import type { IProcessingContext } from '../types';
import type { AutomatableV2Node } from '../state/v2NodeAutomation';

type BiquadType = BiquadFilterType;
/**
 * b0, b1, b2, a1, a2 (normiert auf a0). RT-AUDIT-P0-002: ein vorhandenes
 * Float64Array(5) statt eines neuen Arrays pro Berechnung – Float64 hält die
 * Double-Werte exakt, der Klang bleibt bitgleich.
 */
type BiquadCoefficients = Float64Array;

function createBiquadCoefficients(): BiquadCoefficients {
  const co = new Float64Array(5);
  co[0] = 1;
  return co;
}

// ---------------------------------------------------------------------------
// Pure DSP-Helfer: Rechenkern in src/core/dsp/dynamicsMath.ts, hier re-exportiert
// (die V2-Paritaetstests lesen toDb/fromDb von diesem Modul).
// ---------------------------------------------------------------------------

export {  fromDb, smoothingCoefficient,  } from '../../dsp/dynamicsMath';

/**
 * Berechnet die RBJ-Biquad-Koeffizienten und schreibt sie in `out`
 * (RT-AUDIT-P0-002/P2-017: allokationsfrei, kein Array-Literal/`slice`).
 */
export function computeBiquadCoefficients(
  type: BiquadType,
  freq: number,
  gainDb: number,
  q: number,
  sampleRate: number,
  out: BiquadCoefficients,
  matched = false,
): BiquadCoefficients {
  // TODO 2.4 B7: Klemmen und RBJ-Formeln aus `shared/eqMath.ts` (eine Quelle für
  // Monitor, Backend-Main und Worklet). Frequenz [20 Hz, 0,999·Nyquist], Q [0,1; 18],
  // Gain ±24 dB, Shelf-Steilheit begrenzt.
  const sr = Math.max(8000, Number.isFinite(sampleRate) ? sampleRate : 48000);
  const g = clampEqGain(gainDb);
  // ARCH-AUDIO-002: Bei 0 dB Gain muss ein Shelf-/Peaking-Filter exakt
  // transparent sein (RBJ-Formeln degenerieren bei A=1 sonst zu b1≠a1).
  // Nur Gain-Typen (Glocke/Shelf/Tilt) sind bei 0 dB exakt flach (TODO 2.4 C2).
  if (eqTypeUsesGain(type) && Math.abs(g) < 1e-9) {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
    out[3] = 0;
    out[4] = 0;
    return out;
  }
  const qq = clampShelfSlope(type, clampEqQ(q, 0.707), g);
  writeBiquadCoefficients(type, clampEqFreq(freq, sr), g, qq, sr, out, matched);
  for (let i = 0; i < 5; i++) if (!Number.isFinite(out[i])) out[i] = 0;
  return out;
}

class BiquadState {
  /**
   * Referenz auf einen GETEILTEN Koeffizientensatz (je Band bzw. je Filter);
   * Neuberechnungen schreiben dort hinein, die Zustände sehen sie sofort.
   */
  private readonly co: BiquadCoefficients;
  private z1 = 0;
  private z2 = 0;

  constructor(co: BiquadCoefficients) {
    this.co = co;
  }

  reset(): void {
    this.z1 = 0;
    this.z2 = 0;
  }

  process(x: number): number {
    // Indexzugriff statt Array-Destrukturierung (kein Iterator pro Sample).
    const co = this.co;
    const b0 = co[0];
    const b1 = co[1];
    const b2 = co[2];
    const a1 = co[3];
    const a2 = co[4];
    let y = b0 * x + this.z1;
    if (!Number.isFinite(y)) y = 0;
    let z1 = b1 * x - a1 * y + this.z2;
    let z2 = b2 * x - a2 * y;
    if (!Number.isFinite(z1)) z1 = 0;
    if (!Number.isFinite(z2)) z2 = 0;
    this.z1 = z1;
    this.z2 = z2;
    return y;
  }
}

// ---------------------------------------------------------------------------
// ParametricEqNode
// ---------------------------------------------------------------------------

export interface EqBandSpec {
  id: string;
  type: BiquadType;
  freq: number;
  q: number;
  /** TODO 2.4 C2: Steilheit der Cuts (12/24/36/48 dB/Okt.); fehlend = 12. */
  slope?: number;
}

/** Vorab angelegte Kanäle je Band-Stufe; mehr Kanäle wachsen einmalig. */
const EQ_PREALLOC_CHANNELS = 2;

const DEFAULT_EQ_BANDS: EqBandSpec[] = [
  { id: 'low', type: 'lowshelf', freq: 220, q: 0.707 },
  { id: 'mid', type: 'peaking', freq: 1000, q: 1 },
  { id: 'high', type: 'highshelf', freq: 4000, q: 0.707 },
];

export class ParametricEqNode extends BaseNode implements AutomatableV2Node {
  readonly bandGains = new Map<string, AudioParameter>();
  /** Zustand je Band, Kaskadenstufe und Kanal: states[band][stage][ch] (C2: max. 4 Stufen vorab). */
  private readonly states: BiquadState[][][];
  private readonly bands: EqBandSpec[];
  /** TODO 2.4 C2: aktueller Typ und Steilheit je Band (Start: Spec). */
  private readonly bandType: EqBandType[];
  private readonly bandSlope: Int32Array;
  /** TODO 2.4 C3: Kanalmodus je Band als Code (`shared/eqMath` EQ_CH_*; 0 = Stereo). */
  private readonly bandChannel: Uint8Array;
  /** Scratch für `eqChannelOut` (L, R), vorab angelegt. */
  private readonly pairScratch = new Float64Array(2);
  /** Aktive Biquad-Stufen je Band (1, Cuts bis 4). */
  private readonly stageCount: Uint8Array;
  /** Gain-Parameter je Band in Bandreihenfolge (kein Map-Lookup pro Block). */
  private readonly bandParams: (AudioParameter | undefined)[];
  /**
   * RT-AUDIT-P0-002: Koeffizienten je Band, nur bei geändertem Gain bzw.
   * geänderter Sample-Rate neu berechnet (vorher `bands.map` + `slice` pro Block).
   */
  private readonly coeffs: BiquadCoefficients[][];
  private readonly coeffGain: Float64Array;
  /** 1 = Band ist bei 0 dB exakt transparent und wird im Sample-Loop übersprungen. */
  private readonly bandFlat: Uint8Array;
  /** TODO 2.4 C2 Rest: Güte je Band (Start = Spec-Güte), per `setBandQ` änderbar. */
  private readonly bandQ: Float64Array;
  private coeffSampleRate = Number.NaN;
  /** TODO 2.4 C4: Glocken als „matched“-Entwurf (kein Cramping nahe Nyquist); Standard matched (`EQ_DEFAULT_DESIGN`). */
  private matched = EQ_DEFAULT_DESIGN === 'matched';
  /** TODO 2.4 B: Rechen-Scratch je Stufe; instabile Sätze werden verworfen und gezählt. */
  private readonly coScratch: BiquadCoefficients[] = Array.from({ length: EQ_MAX_CASCADE }, () => createBiquadCoefficients());
  /** TODO 2.4 B: Anzahl verworfener instabiler Koeffizientensätze (letzter stabiler Satz bleibt). */
  unstableRejected = 0;
  /**
   * TODO 2.4 B3: Vorpegel vor den Bändern (linear). Zielwert und aktueller
   * Wert; ein Wechsel wird linear über einen Block gerampt. 1 = kein Eingriff
   * (flacher EQ bleibt bit-identisch).
   */
  private preampTarget = 1;
  private preampCurrent = 1;
  /**
   * TODO 2.4 C1: nur-Vergleichs-Pegel (linear, Lautheitsausgleich beim A/B)
   * und Delta-Solo (Ausgang = nass − trocken). Lokaler Monitor, flüchtig;
   * nie Teil des gespeicherten Vorpegels.
   */
  private compareTarget = 1;
  private compareCurrent = 1;
  private deltaSolo = false;
  /** Vorrang masterMONK (Betreiber 2026-12-29): umgangen, Wechsel über 5 ms; `wet` 1 = EQ wirkt voll. */
  private bypassed = false;
  private wet = 1;

  constructor(id: string, bands: EqBandSpec[] = DEFAULT_EQ_BANDS) {
    super(id, 'eq', 1, 1);
    this.bands = bands;
    this.bandType = bands.map((b) => b.type);
    this.bandSlope = Int32Array.from(bands, (b) => sanitizeEqSlope(b.slope));
    this.stageCount = Uint8Array.from(bands, (b, i) => eqStageCount(b.type, this.bandSlope[i]));
    this.bandChannel = new Uint8Array(bands.length);
    for (const band of bands) {
      const param = new AudioParameter(band.id, -24, 24, 0);
      this.bandGains.set(band.id, param);
      this.parameters.push(param);
    }
    this.bandParams = bands.map((band) => this.bandGains.get(band.id));
    this.coeffs = bands.map(() => Array.from({ length: EQ_MAX_CASCADE }, () => createBiquadCoefficients()));
    this.states = this.coeffs.map((stages) => stages.map((co) =>
      Array.from({ length: EQ_PREALLOC_CHANNELS }, () => new BiquadState(co))));
    this.coeffGain = new Float64Array(bands.length).fill(Number.NaN);
    this.bandFlat = new Uint8Array(bands.length);
    this.bandQ = Float64Array.from(bands, (b) => b.q);
  }

  /**
   * TODO 2.4 C2 Rest: Güte eines Bands (eqMONK `qs`). Ungültig = Spec-Güte;
   * Klemme 0,1–18 wie `shared/eqMath.ts`. Allokationsfrei, Neuberechnung nur bei Änderung.
   */
  setBandQ(index: number, q: unknown): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.bands.length) return;
    const next = typeof q === 'number' && Number.isFinite(q) && q > 0 ? Math.max(0.1, Math.min(18, q)) : this.bands[index].q;
    if (next === this.bandQ[index]) return;
    this.bandQ[index] = next;
    this.coeffGain[index] = Number.NaN;
  }

  /** TODO 2.4 C4: Entwurf der Glocken umschalten (true = matched). Allokationsfrei, Neuberechnung nur bei Änderung. */
  setMatchedDesign(matched: boolean): void {
    const next = matched === true;
    if (next === this.matched) return;
    this.matched = next;
    this.coeffGain.fill(Number.NaN);
  }

  setBandGain(bandId: string, gainDb: number): void {
    const p = this.bandGains.get(bandId);
    if (p) p.setValue(gainDb);
  }

  getParameter(paramId: string): AudioParameter | undefined {
    return this.bandGains.get(paramId);
  }

  /**
   * TODO 2.4 C2: Filtertyp und Steilheit (Cuts 12/24/36/48 dB/Okt.) eines
   * Bands setzen. Ungültiger Typ = Spec-Typ, ungültige Steilheit = 12.
   * Bei Änderung werden Koeffizienten neu gerechnet und der Bandzustand geleert.
   * Allokationsfrei (alle Kaskadenstufen sind vorab angelegt).
   */
  setBandShape(index: number, type: unknown, slope?: unknown): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.bands.length) return;
    const t: EqBandType = isEqBandType(type) ? type : this.bands[index].type;
    const sl = sanitizeEqSlope(slope);
    if (t === this.bandType[index] && sl === this.bandSlope[index]) return;
    this.bandType[index] = t;
    this.bandSlope[index] = sl;
    this.stageCount[index] = eqStageCount(t, sl);
    this.coeffGain[index] = Number.NaN;
    const stages = this.states[index];
    for (let k = 0; k < stages.length; k++) for (let ch = 0; ch < stages[k].length; ch++) stages[k][ch].reset();
  }

  /**
   * TODO 2.4 C3: Kanalmodus eines Bands (stereo/mid/side/left/right; ungültig = stereo).
   * Bei Änderung wird der Bandzustand geleert. Allokationsfrei.
   */
  setBandChannel(index: number, mode: unknown): void {
    if (!Number.isInteger(index) || index < 0 || index >= this.bands.length) return;
    const code = eqChannelCode(sanitizeEqChannelMode(mode));
    if (code === this.bandChannel[index]) return;
    this.bandChannel[index] = code;
    const stages = this.states[index];
    for (let k = 0; k < stages.length; k++) for (let ch = 0; ch < stages[k].length; ch++) stages[k][ch].reset();
  }

  /** Aktueller Kanalmodus eines Bands (Diagnose/Tests). */
  getBandChannel(index: number): EqChannelMode | undefined {
    return index >= 0 && index < this.bandChannel.length
      ? (['stereo', 'mid', 'side', 'left', 'right'] as const)[this.bandChannel[index]] : undefined;
  }

  /** Aktueller Typ eines Bands (Diagnose/Tests). */
  getBandType(index: number): EqBandType | undefined {
    return this.bandType[index];
  }

  /** Aktuelle Steilheit eines Bands in dB/Okt. (Diagnose/Tests). */
  getBandSlope(index: number): number | undefined {
    return index >= 0 && index < this.bandSlope.length ? this.bandSlope[index] : undefined;
  }

  /** TODO 2.4 B3: Vorpegel in dB (Aufrufer prüft/klemmt, z. B. `sanitizeEqPreampDb`). */
  setPreampDb(db: number): void {
    this.preampTarget = Number.isFinite(db) && db !== 0 ? Math.pow(10, db / 20) : 1;
  }

  /** Ganzen EQ umgehen (masterMONK-EQ hat Vorrang) – wie im Backend-Main über 5 ms. */
  setBypassed(bypassed: boolean): void { this.bypassed = bypassed === true; }
  get isBypassed(): boolean { return this.bypassed; }

  /** TODO 2.4 C1: Vergleichs-Pegel in dB (±12) und Delta-Solo setzen. */
  setCompare(gainDb: number, deltaSolo: boolean): void {
    const db = Number.isFinite(gainDb) ? Math.max(-12, Math.min(12, gainDb)) : 0;
    this.compareTarget = db !== 0 ? Math.pow(10, db / 20) : 1;
    this.deltaSolo = deltaSolo === true;
  }

  process(ctx: IProcessingContext): void {
    const block = this.prepareProcess(ctx);
    if (!block) return;
    const { input, out, len } = block;
    if (this.bypassed && this.wet === 0) { this.outputs[0].buffer = input; return; }
    const sampleRateChanged = ctx.sampleRate !== this.coeffSampleRate;
    this.coeffSampleRate = ctx.sampleRate;
    for (let b = 0; b < this.bands.length; b++) {
      const gain = this.bandParams[b]?.getValueAtTime(ctx.currentTime) ?? 0;
      // Object.is: NaN-Startwert erzwingt die erste Berechnung, −0/+0 bleiben getrennt.
      if (!sampleRateChanged && Object.is(gain, this.coeffGain[b])) continue;
      this.coeffGain[b] = gain;
      const band = this.bands[b];
      const bandQ = this.bandQ[b];
      const type = this.bandType[b];
      const stages = this.stageCount[b];
      // TODO 2.4 C2: Cut-Kaskade mit Butterworth-Güten; eine Stufe = Band-Güte (wie bisher).
      // TODO 2.4 B: erst in den Scratch rechnen; nur stabile Sätze übernehmen.
      let stable = true;
      for (let k = 0; k < stages; k++) {
        computeBiquadCoefficients(type, band.freq, gain, cutStageQ(stages, k, bandQ), ctx.sampleRate, this.coScratch[k], this.matched);
        if (!isStableBiquad(this.coScratch[k])) stable = false;
      }
      if (!stable) { this.unstableRejected++; continue; }
      for (let k = 0; k < stages; k++) this.coeffs[b][k].set(this.coScratch[k]);
      const co = this.coeffs[b][0];
      const flat = stages === 1 && co[0] === 1 && co[1] === 0 && co[2] === 0 && co[3] === 0 && co[4] === 0 ? 1 : 0;
      // Flaches Band: überspringen und Zustand leeren, damit beim Wiedereinschalten
      // kein veralteter Filterzustand nachklingt.
      if (flat && !this.bandFlat[b]) {
        const bandStates = this.states[b];
        for (let k = 0; k < bandStates.length; k++) for (let ch = 0; ch < bandStates[k].length; ch++) bandStates[k][ch].reset();
      }
      this.bandFlat[b] = flat;
    }
    // Mehr als die vorab angelegten Kanäle: Zustand einmalig vergrößern.
    for (let ch = 0; ch < input.length; ch++) {
      if (!this.states[0]?.[0]?.[ch]) {
        for (let band = 0; band < this.bands.length; band++) {
          for (let k = 0; k < EQ_MAX_CASCADE; k++) this.states[band][k][ch] = new BiquadState(this.coeffs[band][k]);
        }
      }
    }
    const g0 = this.preampCurrent;
    const g1 = this.preampTarget;
    const preamp = g0 !== 1 || g1 !== 1;
    const gStep = len > 0 ? (g1 - g0) / len : 0;
    this.preampCurrent = g1;
    const c0 = this.compareCurrent;
    const c1 = this.compareTarget;
    const compare = c0 !== 1 || c1 !== 1;
    const cStep = len > 0 ? (c1 - c0) / len : 0;
    this.compareCurrent = c1;
    const delta = this.deltaSolo;
    // TODO 2.4 C3: nur wenn ein aktives Band nicht Stereo ist, laufen L/R paarweise
    // (Mid/Side/Links/Rechts); sonst der bisherige Pfad, damit Stereo bit-identisch bleibt.
    let paired = false;
    if (out.length >= 2) {
      for (let band = 0; band < this.bands.length; band++) {
        if (this.bandFlat[band] === 0 && this.bandChannel[band] !== EQ_CH_STEREO) { paired = true; break; }
      }
    }
    if (paired) {
      const pair = this.pairScratch;
      const outL = out[0];
      const outR = out[1];
      for (let i = 0; i < len; i++) {
        const dryL = outL[i];
        const dryR = outR[i];
        let l = dryL;
        let r = dryR;
        if (preamp) { const g = g0 === g1 ? g1 : g0 + gStep * (i + 1); l *= g; r *= g; }
        for (let band = 0; band < this.bands.length; band++) {
          if (this.bandFlat[band] !== 0) continue;
          const st = this.states[band];
          const n = this.stageCount[band];
          const code = this.bandChannel[band];
          if (code === EQ_CH_STEREO) {
            for (let k = 0; k < n; k++) l = st[k][0].process(l);
            for (let k = 0; k < n; k++) r = st[k][1].process(r);
          } else {
            const slot = code === EQ_CH_RIGHT ? 1 : 0;
            let x = eqChannelIn(code, l, r);
            for (let k = 0; k < n; k++) x = st[k][slot].process(x);
            eqChannelOut(code, l, r, x, pair);
            l = pair[0];
            r = pair[1];
          }
        }
        if (delta) { l -= dryL; r -= dryR; }
        if (compare) { const c = c0 === c1 ? c1 : c0 + cStep * (i + 1); l *= c; r *= c; }
        outL[i] = Number.isFinite(l) ? l : 0;
        outR[i] = Number.isFinite(r) ? r : 0;
      }
    }
    for (let ch = paired ? 2 : 0; ch < out.length; ch++) {
      for (let i = 0; i < len; i++) {
        const dry = out[ch][i];
        let s = dry;
        if (preamp) s *= g0 === g1 ? g1 : g0 + gStep * (i + 1);
        for (let band = 0; band < this.bands.length; band++) {
          if (this.bandFlat[band] !== 0) continue;
          // Weitere Kanäle (> 2) im Paarbetrieb: nur Stereo-Bänder wirken.
          if (paired && this.bandChannel[band] !== EQ_CH_STEREO) continue;
          const st = this.states[band];
          const n = this.stageCount[band];
          for (let k = 0; k < n; k++) s = st[k][ch].process(s);
        }
        if (delta) s -= dry;
        if (compare) s *= c0 === c1 ? c1 : c0 + cStep * (i + 1);
        out[ch][i] = Number.isFinite(s) ? s : 0;
      }
    }
    if (this.bypassed || this.wet < 1) this.blendBypass(input, out, len, ctx.sampleRate);
    this.outputs[0].buffer = out;
  }

  private blendBypass(input: Float32Array[], out: Float32Array[], len: number, sampleRate: number): void {
    const step = (this.bypassed ? -1 : 1) / Math.max(1, Math.round(sampleRate * 0.005)), w0 = this.wet;
    for (let ch = 0; ch < out.length; ch++) {
      const dry = input[ch] ?? input[0], o = out[ch];
      for (let i = 0; i < len; i++) o[i] = dry[i] + (o[i] - dry[i]) * Math.max(0, Math.min(1, w0 + step * (i + 1)));
    }
    this.wet = Math.max(0, Math.min(1, w0 + step * len));
    if (this.wet === 0) for (const band of this.states) for (const stage of band) for (const state of stage) state?.reset();
  }

  reset(): void {
    for (const band of this.states) {
      for (const stage of band) for (const state of stage) state?.reset();
    }
    this.outputs[0].buffer = null;
  }
}

// ---------------------------------------------------------------------------
// DspFilterNode
// ---------------------------------------------------------------------------

/** RT-AUDIT-P2-017: Koeffizienten-Update höchstens alle 16 Samples (16 − 1 als Bitmaske). */
const DSP_COEFF_INTERVAL_MASK = 15;

export class DspFilterNode extends BaseNode implements AutomatableV2Node {
  readonly cutoff: AudioParameter;
  /** Cutoff-Gleitlänge in Samples (0 = aus, Standard); Backend-Main setzt 5 ms. */
  cutoffGlideSamples = 0;
  private glideCutoff = Number.NaN;
  readonly resonance: AudioParameter;
  readonly depth: AudioParameter;
  readonly drive: AudioParameter;
  private readonly lowpassStates: BiquadState[] = [];
  /** Geteilter Lowpass-Koeffizientensatz aller Kanäle (in-place aktualisiert). */
  private readonly lowpassCoeffs = createBiquadCoefficients();
  private env = 0;
  /**
   * DSP-P1-OVS-001: der tanh-Saettiger laeuft oversampled (Default 2x,
   * minimalphasige Halbband-FIR, ~3 Samples Zusatzlatenz). Faktor 1 = der
   * bisherige 1x-Pfad, bit-identisch. Zustand je Kanal, vorab angelegt.
   */
  private readonly oversampler = new Oversampler(DEFAULT_SATURATOR_OVERSAMPLING, 'minimum', 2);
  private readonly shaper = new TanhDriveShaper();
  /** Lief der Saettiger im letzten Block oversampled? (Zustand frisch beim Einschalten) */
  private oversamplingActive = false;

  constructor(id: string) {
    super(id, 'dsp', 1, 1);
    this.cutoff = new AudioParameter('cutoff', 20, 20000, 1000);
    this.resonance = new AudioParameter('resonance', 0.1, 1, 0.5);
    this.depth = new AudioParameter('depth', 0, 1, 0.4);
    this.drive = new AudioParameter('drive', 0, 1, 0);
    this.parameters.push(this.cutoff, this.resonance, this.depth, this.drive);
  }

  /** Oversampling-Faktor des Saettigers (1 = aus, 2, 4). */
  get oversamplingFactor(): OversamplingFactor {
    return this.oversampler.factor;
  }

  /**
   * DSP-P1-OVS-001: Oversampling-Faktor setzen (1 | 2 | 4; andere Werte werden
   * normalisiert). Keine Allokation, der Filterzustand startet frisch.
   */
  setOversampling(factor: number): void {
    this.oversampler.setFactor(normalizeOversamplingFactor(factor, this.oversampler.factor));
    this.oversamplingActive = false;
  }

  /**
   * Zusatzlatenz in Samples zum Zeitpunkt `time` (fuer PDC/Latenzanzeige).
   * Nur wenn der Saettiger laeuft (Drive > 0) und Oversampling an ist –
   * sonst ist der Knoten latenzfrei (Bypass bzw. reiner IIR-Tiefpass).
   */
  latencySamplesAt(time: number): number {
    return this.drive.getValueAtTime(time) > 0 ? this.oversampler.latencySamples : 0;
  }

  /** Aktuelle Zusatzlatenz in Samples (ohne Automation: aktueller Drive-Wert). */
  get latencySamples(): number {
    return this.drive.value > 0 ? this.oversampler.latencySamples : 0;
  }

  process(ctx: IProcessingContext): void {
    const block = this.prepareProcess(ctx);
    if (!block) return;
    const { input, out, len, sr } = block;
    const drive = this.drive.getValueAtTime(ctx.currentTime);
    const depth = this.depth.getValueAtTime(ctx.currentTime);
    // AUDIO-P0-004: Tiefe 0 + Drive 0 = bit-transparenter Bypass (kein Filter-Tail).
    // RT-AUDIT-P0-002: Bypass vor den übrigen (reinen) Berechnungen prüfen.
    if (drive <= 0 && depth <= 0) {
      this.oversamplingActive = false;
      this.outputs[0].buffer = out;
      return;
    }
    // DSP-P1-OVS-001: Saettiger oversampled? Beim Einschalten frischer Zustand
    // (kein Rest aus einer frueheren Drive-Phase).
    const useOversampling = drive > 0 && this.oversampler.factor > 1;
    if (useOversampling) {
      if (!this.oversamplingActive) this.oversampler.reset();
      // Speicher nur bei MEHR Kanaelen als bisher (kein Block-Takt-Fall).
      if (this.oversampler.channelCount < out.length) this.oversampler.ensureChannels(out.length);
      this.shaper.pre = 1 + drive * 2;
      this.shaper.norm = Math.tanh(1 + drive * 1.6);
    }
    this.oversamplingActive = useOversampling;
    const att = smoothingCoefficient(0.02, sr);
    const rel = smoothingCoefficient(0.08, sr);
    const baseCutoff = this.cutoff.getValueAtTime(ctx.currentTime);
    const q = this.resonance.getValueAtTime(ctx.currentTime);
    const driveNorm = Math.tanh(1 + drive * 1.6);

    for (let ch = 0; ch < out.length; ch++) {
      if (!this.lowpassStates[ch]) this.lowpassStates[ch] = new BiquadState(this.lowpassCoeffs);
    }

    let lastCutoff = -1;
    // Opt-in Cutoff-Gleiten (Backend-Main): log. Rampe vom zuletzt wirksamen
    // Wert zum neuen über `cutoffGlideSamples`; 0 = bisheriges Verhalten.
    const glide = this.cutoffGlideSamples;
    if (glide <= 0 || !(this.glideCutoff > 0)) this.glideCutoff = baseCutoff;
    const glideTarget = Math.log(baseCutoff);
    let glideLog = Math.log(this.glideCutoff);
    const glideStep = glide > 0 ? (glideTarget - glideLog) / glide : 0;
    let glideLeft = glide > 0 && Math.abs(glideTarget - glideLog) > 1e-9 ? glide : 0;
    for (let i = 0; i < len; i++) {
      if (glideLeft > 0) { glideLog = --glideLeft === 0 ? glideTarget : glideLog + glideStep; }
      let mono = 0;
      for (let ch = 0; ch < input.length; ch++) {
        const inCh = input[ch];
        mono += Math.abs(i < inCh.length ? inCh[i] : 0);
      }
      mono /= Math.max(1, input.length);
      const coef = mono > this.env ? att : rel;
      this.env += coef * (mono - this.env);
      if (this.env < 0) this.env = 0;
      // RT-AUDIT-P2-017: Koeffizienten höchstens alle 16 Samples (die Hüllkurve
      // läuft weiter pro Sample) und in den vorhandenen Satz geschrieben – vorher
      // pro Sample mit neuem Array. Bei statischer Hüllkurve identisch (Sample 0).
      if ((i & DSP_COEFF_INTERVAL_MASK) === 0) {
        const base = glide > 0 ? Math.exp(glideLog) : baseCutoff;
        const modCutoff = Math.min(sr / 2 - 1, Math.max(20, base + depth * this.env * 4000));
        if (Math.abs(modCutoff - lastCutoff) > 0.1) {
          lastCutoff = modCutoff;
          computeBiquadCoefficients('lowpass', modCutoff, 0, q, sr, this.lowpassCoeffs);
        }
      }
      for (let ch = 0; ch < out.length; ch++) {
        // Zustände existieren für alle Kanäle (oben angelegt); ohne `?.`/`??`,
        // die den Double-Wert pro Sample boxen würden (RT-AUDIT-P0-002).
        let s = this.lowpassStates[ch].process(out[ch][i]);
        if (drive > 0) {
          s = useOversampling
            ? this.oversampler.process(ch, s, this.shaper)
            : Math.tanh(s * (1 + drive * 2)) / driveNorm;
        }
        out[ch][i] = Number.isFinite(s) ? s : 0;
      }
    }
    if (glide > 0) this.glideCutoff = Math.exp(glideLog);
    this.outputs[0].buffer = out;
  }

  reset(): void {
    for (const state of this.lowpassStates) state?.reset();
    this.env = 0;
    this.glideCutoff = Number.NaN;
    this.oversampler.reset();
    this.oversamplingActive = false;
    this.outputs[0].buffer = null;
  }
}

// ---------------------------------------------------------------------------
// EffectNode (Delay/Reverb/Chorus/Bitcrusher)
// ---------------------------------------------------------------------------

const COMB1 = 1200;
const COMB2 = 1513;
const ALL1 = 583;
const ALL2 = 311;
const CHORUS_LEN = 4000;

/**
 * RT-AUDIT-P1-011: Zustand EINES Kanals (Reverb-Combs/Allpässe, Chorus-Delay,
 * Crusher). Vorher teilten sich alle Kanäle einen Satz: L und R liefen
 * verschachtelt durch dieselben Delay-Lines → Stereo-Übersprechen, halbierte
 * Delay-Zeiten, doppelte Crusher-Rate. Wird einmal je Kanal angelegt (nur bei
 * geänderter Kanalzahl, nicht im Block-Takt).
 */
class FxChannelState {
  readonly comb1 = new Float32Array(COMB1);
  readonly comb2 = new Float32Array(COMB2);
  readonly all1 = new Float32Array(ALL1);
  readonly all2 = new Float32Array(ALL2);
  readonly chorus = new Float32Array(CHORUS_LEN);
  comb1Pos = 0;
  comb2Pos = 0;
  all1Pos = 0;
  all2Pos = 0;
  chorusPos = 0;
  crushCounter = 0;
  crushHold = 0;

  reset(): void {
    this.comb1.fill(0);
    this.comb2.fill(0);
    this.all1.fill(0);
    this.all2.fill(0);
    this.chorus.fill(0);
    this.comb1Pos = this.comb2Pos = this.all1Pos = this.all2Pos = 0;
    this.chorusPos = 0;
    this.crushCounter = 0;
    this.crushHold = 0;
  }
}

export class EffectNode extends BaseNode implements AutomatableV2Node {
  readonly wet: AudioParameter;
  readonly feedback: AudioParameter;
  readonly rate: AudioParameter;
  readonly depth: AudioParameter;
  readonly bits: AudioParameter;
  readonly sampleReduction: AudioParameter;

  /** RT-AUDIT-P1-011: ein Zustandssatz je Kanal (Index = Kanal). */
  private channelStates: FxChannelState[] = [new FxChannelState(), new FxChannelState()];
  /** Chorus-LFO ist kanalübergreifend EIN Oszillator (einmal pro Sample fortgeschrieben). */
  private chorusPhase = 0;

  constructor(id: string) {
    super(id, 'effect', 1, 1);
    this.wet = new AudioParameter('wet', 0, 1, 0.3);
    this.feedback = new AudioParameter('feedback', 0, 0.9, 0.6);
    this.rate = new AudioParameter('rate', 0.05, 10, 0.5);
    this.depth = new AudioParameter('depth', 0, 1, 0.5);
    this.bits = new AudioParameter('bits', 2, 16, 8);
    this.sampleReduction = new AudioParameter('sampleReduction', 1, 64, 1);
    this.parameters.push(this.wet, this.feedback, this.rate, this.depth, this.bits, this.sampleReduction);
  }

  process(ctx: IProcessingContext): void {
    const block = this.prepareProcess(ctx);
    if (!block) return;
    const { out, len, sr } = block;
    const wetAmt = this.wet.getValueAtTime(ctx.currentTime);
    // AUDIO-P0-004: Wet 0 = bit-transparenter Bypass (kein Reverb-/Chorus-Tail).
    if (wetAmt <= 0) {
      this.outputs[0].buffer = out;
      return;
    }
    const fb = this.feedback.getValueAtTime(ctx.currentTime);
    const chorusRate = this.rate.getValueAtTime(ctx.currentTime);
    const chorusDepth = this.depth.getValueAtTime(ctx.currentTime);
    const crushLevels = Math.pow(2, Math.round(this.bits.getValueAtTime(ctx.currentTime)));
    const crushReduction = Math.max(1, Math.round(this.sampleReduction.getValueAtTime(ctx.currentTime)));
    // Zustände nur bei geänderter Kanalzahl nachziehen (nicht im Block-Takt).
    while (this.channelStates.length < out.length) this.channelStates.push(new FxChannelState());
    const phaseStep = 2 * Math.PI * chorusRate / sr;

    for (let i = 0; i < len; i++) {
      const t = (i / sr) + ctx.currentTime;
      // RT-AUDIT-P1-011: LFO einmal pro Sample (vorher pro Kanal → doppelte Rate bei Stereo).
      this.chorusPhase = (this.chorusPhase + phaseStep) % (2 * Math.PI);
      const lfo = Math.sin(this.chorusPhase + t * chorusRate * 0.1);
      const delaySamples = Math.round(1 + chorusDepth * 1500 * (0.5 + 0.5 * lfo));
      for (let ch = 0; ch < out.length; ch++) {
        const st = this.channelStates[ch];
        const x = out[ch][i];
        const rvb = this.reverb(st, x, fb);
        const chrs = this.chorusProcess(st, x, delaySamples);
        const crs = this.crush(st, x, crushLevels, crushReduction);
        const eff = rvb * 0.6 + chrs * 0.2 + crs * 0.2;
        const y = x * (1 - wetAmt) + eff * wetAmt;
        out[ch][i] = Number.isFinite(y) ? y : 0;
      }
    }
    this.outputs[0].buffer = out;
  }

  private reverb(st: FxChannelState, x: number, feedback: number): number {
    x = Math.abs(x) < 1e-20 ? 0 : x;
    const c1out = st.comb1[st.comb1Pos];
    st.comb1[st.comb1Pos] = x + c1out * feedback;
    st.comb1Pos = (st.comb1Pos + 1) % COMB1;
    const c2out = st.comb2[st.comb2Pos];
    st.comb2[st.comb2Pos] = x + c2out * feedback;
    st.comb2Pos = (st.comb2Pos + 1) % COMB2;
    const diff = c1out + c2out;
    const a1read = st.all1[st.all1Pos];
    st.all1[st.all1Pos] = diff + a1read * 0.5;
    st.all1Pos = (st.all1Pos + 1) % ALL1;
    const a2read = st.all2[st.all2Pos];
    st.all2[st.all2Pos] = diff + a2read * 0.5;
    st.all2Pos = (st.all2Pos + 1) % ALL2;
    return (a1read + a2read) * 0.5;
  }

  private chorusProcess(st: FxChannelState, x: number, delaySamples: number): number {
    st.chorus[st.chorusPos] = x;
    const readPos = (st.chorusPos - delaySamples + CHORUS_LEN) % CHORUS_LEN;
    const delayed = st.chorus[readPos];
    st.chorusPos = (st.chorusPos + 1) % CHORUS_LEN;
    return delayed;
  }

  private crush(st: FxChannelState, x: number, levels: number, reduction: number): number {
    if (--st.crushCounter <= 0) {
      st.crushCounter = reduction;
      st.crushHold = x;
    }
    return Math.round(st.crushHold * levels) / levels;
  }

  reset(): void {
    for (const st of this.channelStates) st.reset();
    this.chorusPhase = 0;
    this.outputs[0].buffer = null;
  }
}

// ---------------------------------------------------------------------------
// DynamicsNode
// ---------------------------------------------------------------------------

export class DynamicsNode extends BaseNode implements AutomatableV2Node {
  readonly enabled: AudioParameter;
  readonly threshold: AudioParameter;
  readonly ratio: AudioParameter;
  readonly knee: AudioParameter;
  readonly makeup: AudioParameter;
  readonly attack: AudioParameter;
  readonly release: AudioParameter;
  private compEnvDb = 0;

  constructor(id: string) {
    super(id, 'dynamics', 1, 1);
    this.enabled = new AudioParameter('enabled', 0, 1, 1);
    this.threshold = new AudioParameter('threshold', -60, 0, -18);
    this.ratio = new AudioParameter('ratio', 1, 20, 3);
    this.knee = new AudioParameter('knee', 0, 24, 6);
    this.makeup = new AudioParameter('makeup', -12, 24, 0);
    this.attack = new AudioParameter('attack', 0.0005, 0.5, 0.01);
    this.release = new AudioParameter('release', 0.005, 2, 0.12);
    this.parameters.push(this.enabled, this.threshold, this.ratio, this.knee, this.makeup, this.attack, this.release);
  }

  setEnabled(active: boolean): void {
    this.enabled.setValue(active ? 1 : 0);
  }

  process(ctx: IProcessingContext): void {
    const block = this.prepareProcess(ctx);
    if (!block) return;
    const { input, out, len } = block;
    if (this.enabled.getValueAtTime(ctx.currentTime) <= 0.5) {
      this.outputs[0].buffer = out;
      return;
    }
    const sr = ctx.sampleRate;
    const threshold = this.threshold.getValueAtTime(ctx.currentTime);
    const ratio = this.ratio.getValueAtTime(ctx.currentTime);
    const knee = this.knee.getValueAtTime(ctx.currentTime);
    const makeupDb = this.makeup.getValueAtTime(ctx.currentTime);
    const att = smoothingCoefficient(this.attack.getValueAtTime(ctx.currentTime), sr);
    const rel = smoothingCoefficient(this.release.getValueAtTime(ctx.currentTime), sr);

    for (let i = 0; i < len; i++) {
      let peak = 0;
      for (let ch = 0; ch < input.length; ch++) {
        const inCh = input[ch];
        peak = Math.max(peak, Math.abs(i < inCh.length ? inCh[i] : 0));
      }
      const levelDb = toDb(peak);
      const targetGrDb = Math.max(0, levelDb - compressorCurveDb(levelDb, threshold, ratio, knee));
      const coef = targetGrDb > this.compEnvDb ? att : rel;
      this.compEnvDb += coef * (targetGrDb - this.compEnvDb);
      // Auch NaN/Inf aus einem defekten Eingang: die Hüllkurve erholt sich im nächsten Sample.
      if (!(this.compEnvDb >= 0 && this.compEnvDb < 1000)) this.compEnvDb = 0;
      const gain = fromDb(makeupDb - this.compEnvDb);
      for (let ch = 0; ch < out.length; ch++) {
        let s = out[ch][i] * gain;
        if (!Number.isFinite(s)) s = 0;
        out[ch][i] = Math.max(-4, Math.min(4, s));
      }
    }
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.compEnvDb = 0;
    this.outputs[0].buffer = null;
  }
}

// ---------------------------------------------------------------------------
// MasteringNode
// ---------------------------------------------------------------------------

/**
 * Master-Dynamik (RT-AUDIT-P0-004): Feed-forward-Kompressor mit Attack/Release-
 * Detektor im dB-Bereich, Makeup, Lookahead-Limiter (5 ms) mit True-Peak-
 * Detektor und harter Sicherung ±ceiling. Der Rechenkern liegt in
 * `src/core/dsp/masteringDynamics.ts` (auch vom Legacy-Worklet genutzt).
 *
 * Parameter (alle automatisierbar über `getParameter`):
 *  - threshold (dBFS, Default −14), ratio (Default 3), knee (dB, Default 6)
 *  - makeup (linear 0…4, Default 1), ceiling (linear 0,1…1, Default 0,98)
 *  - release: LIMITER-Release in s (0,005…1, Default 0,05)
 *  - compAttack: Kompressor-Attack in s (0,0005…0,5, Default 0,01 = 10 ms)
 *  - compRelease: Kompressor-Release in s (0,005…2, Default 0,1 = 100 ms)
 *
 * Latenz: `lookaheadSamples` = round(0,005 · sampleRate) (mind. 16), identisch
 * zu `v2MasteringLookaheadSamples` (PDC) und `getLatencyBudgetMs`.
 */
export class MasteringNode extends BaseNode implements AutomatableV2Node {
  readonly threshold: AudioParameter;
  readonly ratio: AudioParameter;
  readonly knee: AudioParameter;
  readonly makeup: AudioParameter;
  readonly ceiling: AudioParameter;
  /** Limiter-Release (Sekunden). */
  readonly release: AudioParameter;
  /** Kompressor-Attack (Sekunden, Default 10 ms). */
  readonly compAttack: AudioParameter;
  /** Kompressor-Release (Sekunden, Default 100 ms). */
  readonly compRelease: AudioParameter;
  private dynamics: MasteringDynamics;
  /**
   * TODO 3.5: Backend-Main-Nachbildung. Gesetzt → die Stufe ist exakt der
   * Backend-Limiter (`configureBackendMainLimiter`), die Kompressor-Parameter
   * oben wirken nicht. `null` → bisherige Mastering-Stufe (Bounce/C0-Kette).
   */
  private backendLimiter: BackendMainLimiterSettings | null = null;

  constructor(id: string, sampleRate = 48000, options: MasteringDynamicsOptions = {}) {
    super(id, 'mastering', 1, 1);
    const d = MASTERING_DEFAULTS;
    this.threshold = new AudioParameter('threshold', -60, 0, d.threshold);
    this.ratio = new AudioParameter('ratio', 1, 20, d.ratio);
    this.knee = new AudioParameter('knee', 0, 24, d.knee);
    this.makeup = new AudioParameter('makeup', 0, 4, d.makeup);
    this.ceiling = new AudioParameter('ceiling', 0.1, 1, d.ceiling);
    this.release = new AudioParameter('release', 0.005, 1, d.release);
    this.compAttack = new AudioParameter('compAttack', 0.0005, 0.5, d.compAttack);
    this.compRelease = new AudioParameter('compRelease', 0.005, 2, d.compRelease);
    this.parameters.push(
      this.threshold, this.ratio, this.knee, this.makeup, this.ceiling,
      this.release, this.compAttack, this.compRelease,
    );
    this.dynamics = new MasteringDynamics(sampleRate, 2, options);
  }

  /**
   * TODO 3.5: Stufe auf den Backend-Main-Limiter festlegen. Nicht im
   * Audio-Callback aufrufen: ein True-Peak-Wechsel legt eine neue Instanz an
   * (Lookahead/Latenz bleiben gleich).
   */
  setBackendLimiter(settings: BackendMainLimiterSettings | null): void {
    if (settings && settings.truePeak !== this.dynamics.truePeak) {
      const sr = this.dynamics.sampleRate;
      this.dynamics = new MasteringDynamics(sr, 2, { truePeak: settings.truePeak });
    }
    this.backendLimiter = settings ? { ...settings } : null;
  }

  /** TODO 3.5: aktuelle Backend-Nachbildung (null = klassische Mastering-Stufe). */
  get backendLimiterSettings(): Readonly<BackendMainLimiterSettings> | null {
    return this.backendLimiter;
  }

  /** True-Peak-Wert (linear) des letzten Frames. */
  get truePeakValue(): number {
    return this.dynamics.truePeakValue;
  }

  /** Lookahead = Latenz des Knotens in Samples (bei der zuletzt genutzten Sample-Rate). */
  get lookaheadSamples(): number {
    return this.dynamics.lookaheadSamples;
  }

  /** Latenz in Sekunden (lookaheadSamples / sampleRate). */
  get latencySeconds(): number {
    return this.dynamics.latencySeconds;
  }

  /** Gain-Reduction des Kompressors in dB (Meter/Tests). */
  get gainReductionDb(): number {
    return this.dynamics.gainReductionDb;
  }

  /** Gain-Reduction des Limiters in dB (Meter/Tests). */
  get limiterGainReductionDb(): number {
    return this.dynamics.limiterGainReductionDb;
  }

  /** Eingriffe der harten Sicherung hinter dem Limiter (Soll: 0). */
  get safetyClipCount(): number {
    return this.dynamics.safetyClipCount;
  }

  process(ctx: IProcessingContext): void {
    const block = this.prepareProcess(ctx);
    if (!block) return;
    const { out, len, sr } = block;
    const t = ctx.currentTime;
    const d = this.dynamics;
    // Allokiert nur beim ersten Block bzw. bei Sample-Rate-/Kanalwechsel.
    d.configure(sr, out.length);
    if (this.backendLimiter) {
      configureBackendMainLimiter(d, this.backendLimiter);
      d.process(out, 0, len);
      this.outputs[0].buffer = out;
      return;
    }
    d.threshold = this.threshold.getValueAtTime(t);
    d.ratio = this.ratio.getValueAtTime(t);
    d.knee = this.knee.getValueAtTime(t);
    d.makeup = this.makeup.getValueAtTime(t);
    d.ceiling = this.ceiling.getValueAtTime(t);
    d.setTimes(
      this.compAttack.getValueAtTime(t),
      this.compRelease.getValueAtTime(t),
      this.release.getValueAtTime(t),
    );
    d.process(out, 0, len);
    this.outputs[0].buffer = out;
  }

  reset(): void {
    this.dynamics.reset();
    this.outputs[0].buffer = null;
  }
}
