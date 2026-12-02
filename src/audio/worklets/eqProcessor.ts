import { EQ_BAND_COUNT, EQ_BANDS } from '../../../shared/eqBands';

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
 * Basiert auf Biquad-Filterkoeffizienten (RBJ Audio EQ Cookbook).
 *
 * Bandzahl, Standardfrequenzen, Güte und Typ kommen aus der SSOT
 * shared/eqBands.ts (appweit 12 Bänder; bis 2026-12-02 stand hier 36).
 */

type FilterType = 'peaking' | 'lowshelf' | 'highshelf' | 'highpass' | 'lowpass';

interface BandState {
  type: FilterType;
  co: number[]; // [b0, b1, b2, a1, a2]
  z: [number, number];
}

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
      this.bands.push({ type: DEFAULT_TYPES[i], co: [1, 0, 0, 0, 0], z: [0, 0] });
      this.bandFreq[i] = DEFAULT_FREQS[i];
      this.bandQ[i] = DEFAULT_QS[i];
    }
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  private onMessage(m: any) {
    if (!m) return;
    if (m.reset) {
      this.bands.forEach((b) => { b.z = [0, 0]; });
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

  // --- Biquad-Setups (RBJ Cookbook) ---
  /** Highpass (high=true) / Lowpass (high=false): gleiche Struktur, nur cw-Vorzeichen im Zähler. */
  private setPass(f: BandState, freq: number, q: number, high: boolean) {
    const w = 2 * Math.PI * freq / sampleRate;
    const alpha = Math.sin(w) / (2 * q);
    const cw = Math.cos(w);
    const cwTerm = high ? cw : -cw;
    const b0 = (1 + cwTerm) / 2, b1 = (high ? -1 : 1) * (1 + cwTerm), b2 = b0;
    const a0 = 1 + alpha, a1 = -2 * cw, a2 = 1 - alpha;
    f.co = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }
  /** Lowshelf (low=true) / Highshelf (low=false): gleiche Struktur, nur Vorzeichen der cw-Terme. */
  private setShelf(f: BandState, gain: number, freq: number, q: number, low: boolean) {
    const w = 2 * Math.PI * freq / sampleRate; const a = Math.pow(10, gain / 40);
    const cw = Math.cos(w), sn = Math.sin(w);
    const alpha = sn / 2 * Math.sqrt((a + 1 / a) * (1 / q - 1) + 2);
    const twoSA = 2 * Math.sqrt(a) * alpha;
    const sign = low ? -1 : 1;
    const b0 = a * ((a + 1) + sign * (a - 1) * cw + twoSA);
    const b1 = low ? 2 * a * ((a - 1) - (a + 1) * cw) : -2 * a * ((a - 1) + (a + 1) * cw);
    const b2 = a * ((a + 1) + sign * (a - 1) * cw - twoSA);
    const a0 = (a + 1) - sign * (a - 1) * cw + twoSA;
    const a1 = low ? -2 * ((a - 1) + (a + 1) * cw) : 2 * ((a - 1) - (a + 1) * cw);
    const a2 = (a + 1) - sign * (a - 1) * cw - twoSA;
    f.co = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }
  private setPeaking(f: BandState, gain: number, freq: number, q: number) {
    const w = 2 * Math.PI * freq / sampleRate; const a = Math.pow(10, gain / 40);
    const cw = Math.cos(w), sn = Math.sin(w);
    const alpha = sn / (2 * q);
    const b0 = 1 + alpha * a, b1 = -2 * cw, b2 = 1 - alpha * a;
    const a0 = 1 + alpha / a, a1 = -2 * cw, a2 = 1 - alpha / a;
    f.co = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }

  // Biquad übertragen (DF2T) – direkter Index-Zugriff (kein Destructuring pro
  // Sample) und Zustands-Guard: ein nicht-finites Sample darf den Bandzustand
  // nicht dauerhaft vergiften (sonst bleibt das Band für immer still, weil die
  // Ausgabe per Number.isFinite auf 0 maskiert wird).
  private biquad(f: BandState, x: number): number {
    const co = f.co;
    const y = co[0] * x + f.z[0];
    const z0 = co[1] * x - co[3] * y + f.z[1];
    const z1 = co[2] * x - co[4] * y;
    f.z[0] = Number.isFinite(z0) ? (Math.abs(z0) < 1e-20 ? 0 : z0) : 0;
    f.z[1] = Number.isFinite(z1) ? (Math.abs(z1) < 1e-20 ? 0 : z1) : 0;
    return y;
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
    for (let ch = 0; ch < output.length; ch++) {
      const inCh = input[ch] || input[0];
      const outCh = output[ch];
      for (let i = 0; i < outCh.length; i++) {
        let s = inCh[i] ?? 0;
        for (let b = 0; b < NUM_BANDS; b++) s = this.biquad(this.bands[b], s);
        outCh[i] = Number.isFinite(s) ? s : 0;
      }
    }
    return true;
  }
}

registerProcessor('eq-processor', EqProcessor);
