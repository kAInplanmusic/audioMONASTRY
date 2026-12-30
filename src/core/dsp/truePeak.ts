/**
 * audioMONASTRY · True-Peak (ITU-R BS.1770-4, Annex 2)
 * ====================================================
 * 4×-Oversampling per Interpolations-FIR (4 Phasen à 12 Taps). Ein Detektor
 * hält die Historie der letzten 12 Samples und liefert für jedes Eingangs-
 * Sample den maximalen True-Peak über die vier Zwischenphasen.
 *
 * Die Koeffizienten sind identisch zum Limiter in `masteringDynamics.ts`
 * (dort importiert) – eine Quelle, keine zweite Kopie.
 */

export const TRUE_PEAK_TAPS = 12;
export const TRUE_PEAK_PHASES = 4;

/**
 * Interpolations-FIR für 4×-Oversampling, 48 Taps in 4 Phasen à 12
 * (Tap k gewichtet x[n−k]).
 */
export const TRUE_PEAK_COEFFS = new Float64Array([
  // Phase 0
  0.0017089843750, 0.0109863281250, -0.0196533203125, 0.0332031250000,
  -0.0594482421875, 0.1373291015625, 0.9721679687500, -0.1022949218750,
  0.0476074218750, -0.0266113281250, 0.0148925781250, -0.0083007812500,
  // Phase 1
  -0.0291748046875, 0.0292968750000, -0.0517578125000, 0.0891113281250,
  -0.1665039062500, 0.4650878906250, 0.7797851562500, -0.2003173828125,
  0.1015625000000, -0.0582275390625, 0.0330810546875, -0.0189208984375,
  // Phase 2
  -0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625000000,
  -0.2003173828125, 0.7797851562500, 0.4650878906250, -0.1665039062500,
  0.0891113281250, -0.0517578125000, 0.0292968750000, -0.0291748046875,
  // Phase 3
  -0.0083007812500, 0.0148925781250, -0.0266113281250, 0.0476074218750,
  -0.1022949218750, 0.9721679687500, 0.1373291015625, -0.0594482421875,
  0.0332031250000, -0.0196533203125, 0.0109863281250, 0.0017089843750,
]);

/**
 * Obere Schranke der FIR-Verstärkung: max über die Phasen von Σ|h| (≈ 2,02).
 * Ist max|y| der letzten 12 Samples · TRUE_PEAK_ABS_GAIN ≤ ceiling, kann keine
 * Phase das Ceiling überschreiten (Dreiecksungleichung) – die FIR entfällt
 * dann exakt ohne Genauigkeitsverlust.
 */
export const TRUE_PEAK_ABS_GAIN = ((): number => {
  let max = 0;
  for (let p = 0; p < TRUE_PEAK_PHASES; p++) {
    let sum = 0;
    for (let k = 0; k < TRUE_PEAK_TAPS; k++) sum += Math.abs(TRUE_PEAK_COEFFS[p * TRUE_PEAK_TAPS + k]);
    if (sum > max) max = sum;
  }
  return max;
})();

// Als Konstanten kann der Browser sie direkt einrechnen; die Schleife über das Feld war dreimal so teuer.
const [
  C0, C1, C2, C3, C4, C5, C6, C7, C8, C9, C10, C11,
  C12, C13, C14, C15, C16, C17, C18, C19, C20, C21, C22, C23,
  C24, C25, C26, C27, C28, C29, C30, C31, C32, C33, C34, C35,
  C36, C37, C38, C39, C40, C41, C42, C43, C44, C45, C46, C47,
] = TRUE_PEAK_COEFFS;

/**
 * Zustandsbehafteter True-Peak-Detektor je Kanal. `push()` ist allokationsfrei
 * und liefert den True-Peak des aktuellen Frames (Maximum der 4 Phasen).
 */
export class TruePeakDetector {
  /** Doppelt abgelegte Historie (2·TAPS) → kein Modulo pro Tap. */
  private readonly hist = new Float64Array(2 * TRUE_PEAK_TAPS);
  private pos = 0;
  private line = new Float64Array(128 + TRUE_PEAK_TAPS - 1);

  reset(): void {
    this.hist.fill(0);
    this.pos = 0;
  }

  /** Speist ein Sample ein und liefert max|y| über die 4 Oversampling-Phasen. */
  push(x: number): number {
    const h = this.hist;
    const n = TRUE_PEAK_TAPS;
    const p = this.pos;
    h[p] = x;
    h[p + n] = x;
    const base = p + n;
    let peak = 0;
    for (let ph = 0; ph < TRUE_PEAK_PHASES; ph++) {
      const off = ph * n;
      let acc = 0;
      for (let k = 0; k < n; k++) acc += TRUE_PEAK_COEFFS[off + k] * h[base - k];
      const a = acc < 0 ? -acc : acc;
      if (a > peak) peak = a;
    }
    this.pos = (p + 1) % n;
    return peak;
  }

  /**
   * Höchster True-Peak eines ganzen Blocks – bitgleich zum Maximum aus `push()` je Sample.
   * Stille wird übersprungen. Allokiert nur, wenn der Block größer ist als alle davor.
   */
  blockPeak(samples: Float32Array, length: number): number {
    const n = TRUE_PEAK_TAPS;
    if (this.line.length < length + n - 1) this.line = new Float64Array(length + n - 1);
    const h = this.line, hist = this.hist;
    let loud = false;
    for (let k = 0; k < n - 1; k++) { const v = hist[this.pos + 1 + k]; h[k] = v; if (v !== 0) loud = true; }
    for (let i = 0; i < length; i++) { const v = samples[i]; h[n - 1 + i] = v; if (v !== 0) loud = true; }
    let peak = 0;
    if (loud) for (let i = 0; i < length; i++) {
      const a = Math.abs(C0 * h[i + 11] + C1 * h[i + 10] + C2 * h[i + 9] + C3 * h[i + 8] + C4 * h[i + 7] + C5 * h[i + 6] + C6 * h[i + 5] + C7 * h[i + 4] + C8 * h[i + 3] + C9 * h[i + 2] + C10 * h[i + 1] + C11 * h[i]);
      if (a > peak) peak = a;
      const b = Math.abs(C12 * h[i + 11] + C13 * h[i + 10] + C14 * h[i + 9] + C15 * h[i + 8] + C16 * h[i + 7] + C17 * h[i + 6] + C18 * h[i + 5] + C19 * h[i + 4] + C20 * h[i + 3] + C21 * h[i + 2] + C22 * h[i + 1] + C23 * h[i]);
      if (b > peak) peak = b;
      const c = Math.abs(C24 * h[i + 11] + C25 * h[i + 10] + C26 * h[i + 9] + C27 * h[i + 8] + C28 * h[i + 7] + C29 * h[i + 6] + C30 * h[i + 5] + C31 * h[i + 4] + C32 * h[i + 3] + C33 * h[i + 2] + C34 * h[i + 1] + C35 * h[i]);
      if (c > peak) peak = c;
      const d = Math.abs(C36 * h[i + 11] + C37 * h[i + 10] + C38 * h[i + 9] + C39 * h[i + 8] + C40 * h[i + 7] + C41 * h[i + 6] + C42 * h[i + 5] + C43 * h[i + 4] + C44 * h[i + 3] + C45 * h[i + 2] + C46 * h[i + 1] + C47 * h[i]);
      if (d > peak) peak = d;
    }
    // Die letzten 12 Samples zurück in die Historie: das älteste liegt an Platz 0.
    if (length >= n) { for (let k = 0; k < n; k++) hist[k] = hist[k + n] = h[length - 1 + k]; this.pos = 0; }
    else for (let i = 0; i < length; i++) { hist[this.pos] = hist[this.pos + n] = samples[i]; this.pos = (this.pos + 1) % n; }
    return peak;
  }
}
