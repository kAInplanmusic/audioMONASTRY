import { EQ_BAND_COUNT, EQ_DEFAULT_DESIGN, EQ_BANDS, EQ_MAX_CASCADE, isEqBandType, sanitizeEqChannelMode, sanitizeEqSlope, type EqBandType } from '../../../shared/eqBands';
import { EQ_CH_RIGHT, EQ_CH_STEREO, clampEqFreq, clampEqGain, clampEqQ, clampShelfSlope, eqChannelCode, eqChannelIn, eqChannelOut, writeBandStagesStable } from '../../../shared/eqMath';

/**
 * eqProcessor – 12-Band parametrischer Equalizer (AudioWorklet)
 * ------------------------------------------------------------
 * 12 unabhängige Biquad-Bänder in Serie. Unterstützte Typen (TODO 2.4 C2):
 * peaking · lowshelf · highshelf · highpass · lowpass · notch · bandpass ·
 * allpass · tilt. Cuts (highpass/lowpass) mit Steilheit 12/24/36/48 dB/Okt.
 * als Kaskade aus bis zu 4 Biquads (Zustand vorab angelegt).
 *
 * Steuerung über Port-Nachrichten:
 *   { bands: [{ freq, gain, q, type, slope?, channel? }], reset? }   ← 12-Band-Protokoll
 *   { band: 'low'|'mid'|'high'|'hp', gain, freq, q } ← Legacy (4-Band)
 *
 * Koeffizienten (RBJ Audio EQ Cookbook) aus shared/eqMath.ts. Der Filterzustand
 * liegt je Band und je Kanal (TODO 2.4 A7: vorher teilten L und R einen Zustand).
 *
 * Bandzahl, Standardfrequenzen, Güte und Typ kommen aus der SSOT
 * shared/eqBands.ts (appweit 12 Bänder; bis 2026-12-02 stand hier 36).
 */

type FilterType = EqBandType;

interface BandState {
  type: FilterType;
  /** Steilheit in dB/Okt. (nur Cuts wirksam). */
  slope: number;
  /** Aktive Stufen (1, Cuts bis 4). */
  n: number;
  /** TODO 2.4 C3: Kanalmodus-Code (0 = Stereo, shared/eqMath EQ_CH_*). */
  ch: number;
  /** Koeffizienten je Stufe: [b0, b1, b2, a1, a2]. */
  co: Float64Array[];
  /** DF2T-Zustand je Stufe und Kanal: z[k][2 * ch], z[k][2 * ch + 1]. */
  z: Float64Array[];
}

/** Kanäle mit vorab angelegtem Zustand (Stereo); mehr Kanäle wachsen einmalig. */
const INITIAL_CHANNELS = 2;

const NUM_BANDS = EQ_BAND_COUNT;

/** Standardwerte je Band (SSOT), falls eine Band-Message ohne freq/q/type kommt. */
const DEFAULT_FREQS = EQ_BANDS.map((b) => b.freq);
const DEFAULT_QS = EQ_BANDS.map((b) => b.q);
const DEFAULT_TYPES: FilterType[] = EQ_BANDS.map((b) => b.type);

export class EqProcessor extends AudioWorkletProcessor {
  private bands: BandState[] = [];
  // A-6: Quantum aus der tatsächlichen Blocklänge ableiten (Default 128).
  private blockSize = 128;
  // Block-genaue Gain-Rampen (automate): aktueller Gain + Ziel je Band.
  // TODO 2.4 C5: Parameter und Rampen in Float64 (vorher Float32Array: Rundung von
  // Gain/Frequenz/Güte vor der Koeffizientenberechnung und Drift der Rampenschritte).
  private bandGain = new Float64Array(NUM_BANDS);
  private bandFreq = new Float64Array(NUM_BANDS);
  private bandQ = new Float64Array(NUM_BANDS);
  private rampTargets = new Float64Array(NUM_BANDS);
  private rampSteps = new Int32Array(NUM_BANDS);
  private rampDeltas = new Float64Array(NUM_BANDS);
  /** TODO 2.4 C3: Scratch für eqChannelOut (L, R). */
  private readonly pair = new Float64Array(2);

  constructor() {
    super();
    for (let i = 0; i < NUM_BANDS; i++) {
      this.bands.push({
        type: DEFAULT_TYPES[i],
        slope: 12,
        n: 1,
        ch: EQ_CH_STEREO,
        co: Array.from({ length: EQ_MAX_CASCADE }, () => Float64Array.of(1, 0, 0, 0, 0)),
        z: Array.from({ length: EQ_MAX_CASCADE }, () => new Float64Array(2 * INITIAL_CHANNELS)),
      });
      this.bandFreq[i] = DEFAULT_FREQS[i];
      this.bandQ[i] = DEFAULT_QS[i];
    }
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  /** TODO 2.4 C4: Glocken als matched-Entwurf (`{ design: 'matched' | 'rbj' }`). */
  /** Standard matched (`EQ_DEFAULT_DESIGN`, Betreiber 2026-12-15). */
  private matched = EQ_DEFAULT_DESIGN === 'matched';
  /** TODO 2.4 B: Rechen-Scratch und Zähler verworfener instabiler Koeffizientensätze. */
  private readonly coScratch: Float64Array[] = Array.from({ length: EQ_MAX_CASCADE }, () => new Float64Array(5));
  unstableRejected = 0;

  private onMessage(m: any) {
    if (!m) return;
    if (m.design === 'matched' || m.design === 'rbj') {
      const next = m.design === 'matched';
      if (next !== this.matched) {
        this.matched = next;
        for (let i = 0; i < NUM_BANDS; i++) this.writeBand(this.bands[i], this.bandGain[i], this.bandFreq[i], this.bandQ[i]);
      }
    }
    if (m.reset) {
      this.bands.forEach((b) => { for (const z of b.z) z.fill(0); });
    }
    if (m.type === 'automate' && m.param === 'bandGain' && typeof m.value === 'number') {
      // Band-Gain linear über rampTime (block-genau) rampen – zipper-frei.
      const idx = Math.max(0, Math.min(NUM_BANDS - 1, Number(m.band ?? 0) | 0));
      const steps = Math.max(1, Math.round(Number(m.rampTime ?? 0.02) * sampleRate / Math.max(1, this.blockSize)));
      this.rampTargets[idx] = Math.max(-24, Math.min(24, m.value));
      this.rampSteps[idx] = steps;
      this.rampDeltas[idx] = (this.rampTargets[idx] - this.bandGain[idx]) / steps;
      return;
    }
    if (Array.isArray(m.bands)) {
      // Volles 12-Band-Protokoll: fehlende Bänder werden flach (0 dB) gesetzt.
      for (let i = 0; i < NUM_BANDS; i++) {
        const b = m.bands[i] ?? {};
        const type: FilterType = isEqBandType(b.type) ? b.type : DEFAULT_TYPES[i];
        const gain = Number(b.gain ?? 0);
        const freq = Number(b.freq ?? DEFAULT_FREQS[i]);
        const q = Number(b.q ?? DEFAULT_QS[i]);
        this.configure(i, type, gain, freq, q, sanitizeEqSlope(b.slope));
        const ch = eqChannelCode(sanitizeEqChannelMode(b.channel));
        if (ch !== this.bands[i].ch) {
          for (const z of this.bands[i].z) z.fill(0);
          this.bands[i].ch = ch;
        }
      }
    } else if (m.band !== undefined) {
      // Legacy 4-Band-Protokoll (Abwärtskompatibilität zu setEqBand).
      const legacy: Record<string, { idx: number; type: FilterType }> = {
        hp: { idx: 0, type: 'highpass' },
        low: { idx: 1, type: 'lowshelf' },
        mid: { idx: 2, type: 'peaking' },
        high: { idx: 3, type: 'highshelf' },
      };
      const slot = legacy[m.band];
      if (slot) {
        this.configure(slot.idx, slot.type, Number(m.gain ?? 0), Number(m.freq ?? 1000), Number(m.q ?? 1));
      }
    }
  }

  private configure(i: number, type: FilterType, gain: number, freq: number, q: number, slope = 12) {
    const b = this.bands[i];
    if (!b) return;
    // TODO 2.4 C5: dieselben Klemmen wie Monitor/Backend (shared/eqMath.ts): Frequenz
    // [20 Hz, 0,999·Nyquist], Güte 0,1–18 (vorher 10 Hz–22 kHz und Güte ≤ 12).
    const g = clampEqGain(gain);
    const f = clampEqFreq(freq, sampleRate);
    const qq = clampEqQ(q, 0.707);
    if (type !== b.type || slope !== b.slope) {
      // Typ/Steilheit gewechselt: Zustand leeren (kein Nachklingen der alten Kaskade).
      for (const z of b.z) z.fill(0);
    }
    b.type = type;
    b.slope = slope;
    this.bandGain[i] = g;
    this.bandFreq[i] = f;
    this.bandQ[i] = qq;
    this.writeBand(b, g, f, qq);
  }

  /** Koeffizienten aller Stufen (shared/eqMath.ts, RBJ Cookbook). */
  private writeBand(b: BandState, gain: number, freq: number, q: number) {
    // Shelf-Steilheit begrenzen (sonst NaN-Koeffizienten bei großer Güte), wie Monitor/Backend.
    // TODO 2.4 B: instabile Sätze verwerfen, letzter stabiler Satz bleibt (gezählt).
    const n = writeBandStagesStable(b.type, freq, gain, clampShelfSlope(b.type, q, gain), b.slope, sampleRate, b.co, this.coScratch, this.matched);
    if (n < 0) this.unstableRejected++;
    else b.n = n;
  }

  // Biquad übertragen (DF2T) – direkter Index-Zugriff (kein Destructuring pro
  // Sample) und Zustands-Guard: ein nicht-finites Sample darf den Bandzustand
  // nicht dauerhaft vergiften (sonst bleibt das Band für immer still, weil die
  // Ausgabe per Number.isFinite auf 0 maskiert wird).
  private biquad(co: Float64Array, z: Float64Array, x: number, ch: number): number {
    const k = 2 * ch;
    const y = co[0] * x + z[k];
    const z0 = co[1] * x - co[3] * y + z[k + 1];
    const z1 = co[2] * x - co[4] * y;
    z[k] = Number.isFinite(z0) ? (Math.abs(z0) < 1e-20 ? 0 : z0) : 0;
    z[k + 1] = Number.isFinite(z1) ? (Math.abs(z1) < 1e-20 ? 0 : z1) : 0;
    return y;
  }

  /** Nur bei mehr als INITIAL_CHANNELS Kanälen: Zustand einmalig vergrößern. */
  private ensureChannels(channels: number): void {
    if (this.bands[0].z[0].length >= 2 * channels) return;
    for (const b of this.bands) {
      b.z = b.z.map((old) => {
        const z = new Float64Array(2 * channels);
        z.set(old);
        return z;
      });
    }
  }

  /** Block-genau: laufende Band-Gain-Rampen einen Schritt bewegen + neu konfigurieren. */
  private stepRamps(): void {
    for (let i = 0; i < NUM_BANDS; i++) {
      if (this.rampSteps[i] <= 0) continue;
      this.rampSteps[i] -= 1;
      if (this.rampSteps[i] <= 0) this.bandGain[i] = this.rampTargets[i];
      else this.bandGain[i] += this.rampDeltas[i];
      // Koeffizienten mit geramptem Gain neu berechnen (nur aktive Bänder).
      this.writeBand(this.bands[i], this.bandGain[i], this.bandFreq[i], this.bandQ[i]);
    }
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) { // NOSONAR: AudioWorkletProcessor muss true liefern
    const input = inputs[0];
    const output = outputs[0];
    // Beide Seiten pruefen: ein Throw aus process() kann den Knoten dauerhaft
    // stumm schalten (vgl. masteringProcessor/dynamicsProcessor).
    if (!input || !input[0] || !output || !output[0]) return true;
    this.blockSize = input[0].length || this.blockSize; // A-6
    this.stepRamps(); // block-genaue Band-Gain-Rampen (automate)
    this.ensureChannels(output.length);
    // TODO 2.4 C3: L/R paarweise, sobald ein Band nicht Stereo ist; sonst bisheriger Pfad.
    let paired = false;
    if (output.length >= 2) for (let b = 0; b < NUM_BANDS; b++) if (this.bands[b].ch !== EQ_CH_STEREO) { paired = true; break; }
    if (paired) {
      const inL = input[0];
      const inR = input[1] || input[0];
      const outL = output[0];
      const outR = output[1];
      const pair = this.pair;
      for (let i = 0; i < outL.length; i++) {
        let l = inL[i] ?? 0;
        let r = inR[i] ?? 0;
        for (let b = 0; b < NUM_BANDS; b++) {
          const band = this.bands[b];
          if (band.ch === EQ_CH_STEREO) {
            for (let k = 0; k < band.n; k++) l = this.biquad(band.co[k], band.z[k], l, 0);
            for (let k = 0; k < band.n; k++) r = this.biquad(band.co[k], band.z[k], r, 1);
          } else {
            const slot = band.ch === EQ_CH_RIGHT ? 1 : 0;
            let x = eqChannelIn(band.ch, l, r);
            for (let k = 0; k < band.n; k++) x = this.biquad(band.co[k], band.z[k], x, slot);
            eqChannelOut(band.ch, l, r, x, pair);
            l = pair[0];
            r = pair[1];
          }
        }
        outL[i] = Number.isFinite(l) ? l : 0;
        outR[i] = Number.isFinite(r) ? r : 0;
      }
    }
    for (let ch = paired ? 2 : 0; ch < output.length; ch++) {
      const inCh = input[ch] || input[0];
      const outCh = output[ch];
      for (let i = 0; i < outCh.length; i++) {
        let s = inCh[i] ?? 0;
        for (let b = 0; b < NUM_BANDS; b++) {
          const band = this.bands[b];
          if (paired && band.ch !== EQ_CH_STEREO) continue;
          for (let k = 0; k < band.n; k++) s = this.biquad(band.co[k], band.z[k], s, ch);
        }
        outCh[i] = Number.isFinite(s) ? s : 0;
      }
    }
    return true;
  }
}

registerProcessor('eq-processor', EqProcessor);
