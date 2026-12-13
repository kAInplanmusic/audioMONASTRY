import { EQ_BAND_COUNT, EQ_BANDS } from '../../../shared/eqBands';
import { writeBiquadCoefficients } from '../../../shared/eqMath';

/**
 * eqProcessor – 12-Band parametrischer Equalizer (AudioWorklet)
 * ------------------------------------------------------------
 * 12 unabhängige Biquad-Bänder in Serie. Unterstützte Typen:
 * peaking · lowshelf · highshelf · highpass · lowpass
 *
 * Steuerung über Port-Nachrichten:
 *   { bands: [{ freq, gain, q, type }], reset? }   ← 12-Band-Protokoll
 *   { band: 'low'|'mid'|'high'|'hp', gain, freq, q } ← Legacy (4-Band)
 *
 * Koeffizienten (RBJ Audio EQ Cookbook) aus shared/eqMath.ts. Der Filterzustand
 * liegt je Band und je Kanal (TODO 2.4 A7: vorher teilten L und R einen Zustand).
 *
 * Bandzahl, Standardfrequenzen, Güte und Typ kommen aus der SSOT
 * shared/eqBands.ts (appweit 12 Bänder; bis 2026-12-02 stand hier 36).
 */

type FilterType = 'peaking' | 'lowshelf' | 'highshelf' | 'highpass' | 'lowpass';

interface BandState {
  type: FilterType;
  co: Float64Array; // [b0, b1, b2, a1, a2]
  /** DF2T-Zustand je Kanal: z[2 * ch], z[2 * ch + 1]. */
  z: Float64Array;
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
  private bandGain = new Float32Array(NUM_BANDS);
  private bandFreq = new Float32Array(NUM_BANDS);
  private bandQ = new Float32Array(NUM_BANDS);
  private rampTargets = new Float32Array(NUM_BANDS);
  private rampSteps = new Int32Array(NUM_BANDS);
  private rampDeltas = new Float32Array(NUM_BANDS);

  constructor() {
    super();
    for (let i = 0; i < NUM_BANDS; i++) {
      this.bands.push({ type: DEFAULT_TYPES[i], co: Float64Array.of(1, 0, 0, 0, 0), z: new Float64Array(2 * INITIAL_CHANNELS) });
      this.bandFreq[i] = DEFAULT_FREQS[i];
      this.bandQ[i] = DEFAULT_QS[i];
    }
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  private onMessage(m: any) {
    if (!m) return;
    if (m.reset) {
      this.bands.forEach((b) => { b.z.fill(0); });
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
        const type = (b.type as FilterType) ?? DEFAULT_TYPES[i];
        const gain = Number(b.gain ?? 0);
        const freq = Number(b.freq ?? DEFAULT_FREQS[i]);
        const q = Number(b.q ?? DEFAULT_QS[i]);
        this.configure(i, type, gain, freq, q);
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

  private configure(i: number, type: FilterType, gain: number, freq: number, q: number) {
    const b = this.bands[i];
    if (!b) return;
    b.type = type;
    const g = Math.max(-24, Math.min(24, gain));
    const f = Math.max(10, Math.min(22000, freq));
    const qq = Math.max(0.1, Math.min(12, q));
    this.bandGain[i] = g;
    this.bandFreq[i] = f;
    this.bandQ[i] = qq;
    switch (type) {
      case 'highpass': this.setPass(b, f, qq, true); break;
      case 'lowpass': this.setPass(b, f, qq, false); break;
      case 'lowshelf': this.setShelf(b, g, f, qq, true); break;
      case 'highshelf': this.setShelf(b, g, f, qq, false); break;
      default: this.setPeaking(b, g, f, qq);
    }
  }

  // --- Biquad-Setups: Rechnung in shared/eqMath.ts (RBJ Cookbook) ---
  private setPass(f: BandState, freq: number, q: number, high: boolean) {
    writeBiquadCoefficients(high ? 'highpass' : 'lowpass', freq, 0, q, sampleRate, f.co);
  }
  private setShelf(f: BandState, gain: number, freq: number, q: number, low: boolean) {
    writeBiquadCoefficients(low ? 'lowshelf' : 'highshelf', freq, gain, q, sampleRate, f.co);
  }
  private setPeaking(f: BandState, gain: number, freq: number, q: number) {
    writeBiquadCoefficients('peaking', freq, gain, q, sampleRate, f.co);
  }

  // Biquad übertragen (DF2T) – direkter Index-Zugriff (kein Destructuring pro
  // Sample) und Zustands-Guard: ein nicht-finites Sample darf den Bandzustand
  // nicht dauerhaft vergiften (sonst bleibt das Band für immer still, weil die
  // Ausgabe per Number.isFinite auf 0 maskiert wird).
  private biquad(f: BandState, x: number, ch: number): number {
    const co = f.co;
    const z = f.z;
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
    if (this.bands[0].z.length >= 2 * channels) return;
    for (const b of this.bands) {
      const z = new Float64Array(2 * channels);
      z.set(b.z);
      b.z = z;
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
      const b = this.bands[i];
      switch (b.type) {
        case 'highpass': this.setPass(b, this.bandFreq[i], this.bandQ[i], true); break;
        case 'lowpass': this.setPass(b, this.bandFreq[i], this.bandQ[i], false); break;
        case 'lowshelf': this.setShelf(b, this.bandGain[i], this.bandFreq[i], this.bandQ[i], true); break;
        case 'highshelf': this.setShelf(b, this.bandGain[i], this.bandFreq[i], this.bandQ[i], false); break;
        default: this.setPeaking(b, this.bandGain[i], this.bandFreq[i], this.bandQ[i]);
      }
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
    for (let ch = 0; ch < output.length; ch++) {
      const inCh = input[ch] || input[0];
      const outCh = output[ch];
      for (let i = 0; i < outCh.length; i++) {
        let s = inCh[i] ?? 0;
        for (let b = 0; b < NUM_BANDS; b++) s = this.biquad(this.bands[b], s, ch);
        outCh[i] = Number.isFinite(s) ? s : 0;
      }
    }
    return true;
  }
}

registerProcessor('eq-processor', EqProcessor);
