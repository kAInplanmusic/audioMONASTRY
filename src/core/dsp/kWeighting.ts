/**
 * audioMONASTRY · K-Filter (ITU-R BS.1770-4)
 * ==========================================
 * Zweistufige K-Bewertung (Shelf-Vorfilter + RLB-Hochpass) als eine Quelle
 * für `V2Meters` und den masterMONK-Adapter. `process()` ist allokationsfrei.
 */

/** Biquad-Koeffizienten (normiert, a0 = 1). */
export interface BiquadCoeffs { b0: number; b1: number; b2: number; a1: number; a2: number }

/** Koeffizienten beider K-Stufen bei `sampleRate` (Herleitung nach De Man). */
export function kWeightingCoefficients(sampleRate: number): { shelf: BiquadCoeffs; highpass: BiquadCoeffs } {
  const sr = sampleRate;
  // Stage 1: Pre-filter (High shelf)
  const f0 = 1681.97445095229;
  const G = 3.99984385397334;
  const Q = 0.707175236955419;
  const K = Math.tan(Math.PI * f0 / sr);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416); // De Man: exakter Exponent statt √
  // Bei 48 kHz identisch zur Normtabelle (b0 = 1,53512485958697, a1 = −1,69065929318241).
  const a0 = 1 + K / Q + K * K;
  const shelf = {
    b0: (Vh + Vb * K / Q + K * K) / a0,
    b1: 2 * (K * K - Vh) / a0,
    b2: (Vh - Vb * K / Q + K * K) / a0,
    a1: 2 * (K * K - 1) / a0,
    a2: (1 - K / Q + K * K) / a0,
  };
  // Stage 2: RLB filter (High pass)
  const f0_2 = 38.13547087602444;
  const Q_2 = 0.5003270373253902;
  const K_2 = Math.tan(Math.PI * f0_2 / sr);
  const b0_2 = 1 / (1 + K_2 / Q_2 + K_2 * K_2);
  const highpass = {
    b0: b0_2,
    b1: -2 * b0_2,
    b2: b0_2,
    a1: 2 * b0_2 * (K_2 * K_2 - 1),
    a2: b0_2 * (1 - K_2 / Q_2 + K_2 * K_2),
  };
  return { shelf, highpass };
}

/** Einfacher Biquad (Direktform I), allokationsfrei. */
export class Biquad {
  private b0 = 0; private b1 = 0; private b2 = 0;
  private a1 = 0; private a2 = 0;
  private x1 = 0; private x2 = 0;
  private y1 = 0; private y2 = 0;

  setCoefficients(b0: number, b1: number, b2: number, a1: number, a2: number): void {
    this.b0 = b0; this.b1 = b1; this.b2 = b2;
    this.a1 = a1; this.a2 = a2;
  }

  process(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }

  reset(): void {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
}

/** K-Filter eines Kanals (Shelf → RLB). */
export class KWeightingFilter {
  private readonly shelf = new Biquad();
  private readonly highpass = new Biquad();

  constructor(sampleRate = 48000) {
    this.setSampleRate(sampleRate);
  }

  setSampleRate(sampleRate: number): void {
    const { shelf: s, highpass: h } = kWeightingCoefficients(sampleRate);
    this.shelf.setCoefficients(s.b0, s.b1, s.b2, s.a1, s.a2);
    this.highpass.setCoefficients(h.b0, h.b1, h.b2, h.a1, h.a2);
  }

  process(x: number): number {
    return this.highpass.process(this.shelf.process(x));
  }

  reset(): void {
    this.shelf.reset();
    this.highpass.reset();
  }
}

/**
 * Kanalgewicht G_i nach ITU-R BS.1770-4 (Tabelle 3) für die Kanalreihenfolge
 * SMPTE/WAVE: 5.1 = L R C LFE Ls Rs, 5.0 = L R C Ls Rs,
 * 7.1 = L R C LFE Lb Rb Ls Rs.
 *
 * - L/R/C (und Mono/Stereo): 1,0
 * - Surround-Kanäle in 60°…120° Azimut (Ls/Rs bei 5.x, Seitenkanäle bei 7.1): 1,41
 * - Rückkanäle bei 7.1 (≈ 135°…150°): 1,0
 * - LFE: 0 (von der Messung ausgeschlossen)
 *
 * Mono/Stereo/3-Kanal liefert 1,0 → bitgleich zur ungewichteten Summe.
 */
export function bs1770ChannelWeight(index: number, channelCount: number): number {
  if (channelCount === 5) return index >= 3 ? 1.41 : 1.0;
  if (channelCount === 6) {
    if (index === 3) return 0;
    return index >= 4 ? 1.41 : 1.0;
  }
  if (channelCount === 8) {
    if (index === 3) return 0;
    return index >= 6 ? 1.41 : 1.0;
  }
  return 1.0;
}
