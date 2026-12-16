/**
 * audioMONASTRY · VisualMONK – Melodie-Signal (TODO V7)
 * ====================================================
 * Eigenes Melodie-Feature statt Mitten/Höhen-Ersatz: Chroma (12 Tonklassen),
 * dominante Tonklasse, Melodie-Onset und Tonhöhenverlauf (steigend/fallend).
 *
 * Gerechnet wird aus dem Spektrum, das der Visual-Analyser ohnehin liefert
 * (`getByteFrequencyData`, Hauptthread im RAF-Takt) – keine Arbeit im
 * Audio-Thread/Worklet. Keine Allokation pro Frame (Puffer werden wiederverwendet).
 */

/** Melodie-Band in Hz (etwa C2 bis C7). */
export const MELODY_BAND_HZ = [65, 2100] as const;
export const PITCH_CLASS_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'] as const;

export interface MelodyFeatures {
  /** 12 Tonklassen (C..B), auf das Maximum normiert (0..1). */
  chroma: number[];
  /** Dominante Tonklasse als Anteil des Oktavkreises: Tonklasse/12 (0..<1). */
  melodyPitch: number;
  /** Klarheit der dominanten Tonklasse (0 = Rauschen/Stille, 1 = reiner Ton). */
  melodyStrength: number;
  /** Neuer Ton/Tonwechsel (positiver Chroma-Fluss, 0..1). */
  melodyOnset: number;
  /** Tonhöhenverlauf: -1 fallend … 0 gleich … +1 steigend (geglättet). */
  melodyContour: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Tonklasse einer Frequenz (A4 = 440 Hz, C = 0). */
export function pitchClassOf(hz: number): number {
  const midi = 69 + 12 * Math.log2(hz / 440);
  return ((Math.round(midi) % 12) + 12) % 12;
}

/**
 * Chroma aus einem Byte-Spektrum (0..255 je Bin, dB-skaliert). Schreibt in `out`
 * (Länge 12) und liefert die Gesamtenergie im Melodie-Band.
 */
export function chromaFromSpectrum(freq: Uint8Array, sampleRate: number, fftSize: number, out: Float32Array): number {
  out.fill(0);
  if (freq.length === 0 || !(sampleRate > 0) || !(fftSize > 0)) return 0;
  const hzPerBin = sampleRate / fftSize;
  const lo = Math.max(1, Math.ceil(MELODY_BAND_HZ[0] / hzPerBin));
  const hi = Math.min(freq.length - 1, Math.floor(MELODY_BAND_HZ[1] / hzPerBin));
  let total = 0;
  for (let i = lo; i <= hi; i += 1) {
    const v = freq[i] / 255;
    if (v <= 0) continue;
    // dB-Skala grob zurück in Energie: hohe Potenz betont Spitzen (Teiltöne) gegenüber Rauschen.
    const w = v ** 6;
    out[pitchClassOf(i * hzPerBin)] += w;
    total += w;
  }
  return total;
}

/** Stärkster Bin im Melodie-Band, parabolisch verfeinert → Frequenz in Hz (0 = nichts). */
export function peakFrequency(freq: Uint8Array, sampleRate: number, fftSize: number): number {
  if (freq.length === 0 || !(sampleRate > 0) || !(fftSize > 0)) return 0;
  const hzPerBin = sampleRate / fftSize;
  const lo = Math.max(1, Math.ceil(MELODY_BAND_HZ[0] / hzPerBin));
  const hi = Math.min(freq.length - 2, Math.floor(MELODY_BAND_HZ[1] / hzPerBin));
  let best = -1;
  let bestV = 0;
  for (let i = lo; i <= hi; i += 1) if (freq[i] > bestV) { bestV = freq[i]; best = i; }
  if (best < 0 || bestV < 32) return 0;
  const a = freq[best - 1], b = freq[best], c = freq[best + 1];
  const denom = a - 2 * b + c;
  const offset = denom === 0 ? 0 : clamp(0.5 * (a - c) / denom, -0.5, 0.5);
  return (best + offset) * hzPerBin;
}

/** Zustandsbehaftete Melodie-Analyse (vorheriges Chroma, Tonhöhe, Verlauf). */
export class MelodyTracker {
  private readonly chroma = new Float32Array(12);
  private readonly prev = new Float32Array(12);
  private readonly outChroma: number[] = new Array(12).fill(0);
  private prevMidi = 0;
  private contour = 0;

  constructor(private readonly contourSmoothing = 0.3) {}

  read(freq: Uint8Array, sampleRate: number, fftSize: number): MelodyFeatures {
    const total = chromaFromSpectrum(freq, sampleRate, fftSize, this.chroma);
    let max = 0;
    let arg = 0;
    let sum = 0;
    for (let k = 0; k < 12; k += 1) {
      sum += this.chroma[k];
      if (this.chroma[k] > max) { max = this.chroma[k]; arg = k; }
    }
    let flux = 0;
    for (let k = 0; k < 12; k += 1) {
      const v = max > 0 ? this.chroma[k] / max : 0;
      this.outChroma[k] = v;
      flux += Math.max(0, v - this.prev[k]);
      this.prev[k] = v;
    }
    const silent = total <= 1e-9;
    // Klarheit: Anteil der dominanten Tonklasse an der Summe (1/12 = gleichverteilt → 0).
    const share = sum > 0 ? max / sum : 0;
    const strength = silent ? 0 : clamp((share - 1 / 12) / (1 - 1 / 12), 0, 1);

    const hz = peakFrequency(freq, sampleRate, fftSize);
    if (hz > 0) {
      const midi = 69 + 12 * Math.log2(hz / 440);
      if (this.prevMidi > 0) {
        // Halbtöne pro Frame → -1..1 (2 Halbtöne = voller Ausschlag), geglättet.
        const step = clamp((midi - this.prevMidi) / 2, -1, 1);
        this.contour += (step - this.contour) * this.contourSmoothing;
      }
      this.prevMidi = midi;
    } else {
      this.contour *= 1 - this.contourSmoothing;
    }

    return {
      chroma: this.outChroma,
      melodyPitch: arg / 12,
      melodyStrength: strength,
      melodyOnset: silent ? 0 : clamp(flux / 2, 0, 1),
      melodyContour: clamp(this.contour, -1, 1),
    };
  }

  reset(): void {
    this.prev.fill(0);
    this.prevMidi = 0;
    this.contour = 0;
  }
}
