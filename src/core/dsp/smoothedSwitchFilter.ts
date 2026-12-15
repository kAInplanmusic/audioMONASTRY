import { createBiquadCoefficients, djFilterCoefficients, type DjFilterKind } from './djChannelFilter';

/** Koeffizienten werden alle CHUNK Samples aus der geglätteten Frequenz neu berechnet. */
const CHUNK = 32;
/** Zeitkonstante der Frequenzglättung (log. Bereich) und Dauer der Wet-Rampe. */
const FREQ_TAU_SEC = 0.01;
const WET_RAMP_SEC = 0.005;

/**
 * Geglätteter Stereo-Biquad (Tief-/Hochpass, RBJ-Koeffizienten aus
 * `src/core/dsp/djChannelFilter.ts`). EINE Rechnung für Backend-Main
 * (`server/backendMainProcessors.ts`: DJ-Kanalfilter und Makro-1-Summenfilter)
 * und lokalen Monitor (`MacroFilterNode`: Makro 1, TODO 3.5 (b)). Ohne Allokation pro Block, ohne Vorlauf (keine Latenz).
 * Bypass = Block unverändert (bitgleich); Ein-/Ausschalten und Typwechsel
 * laufen über eine 5-ms-Wet-Rampe, Frequenzänderungen über eine log. Glättung.
 */
export class SmoothedSwitchFilter {
  private kind: DjFilterKind = 'bypass';
  private logFreq = 0;
  private wet = 0;
  private wetTarget = 0;
  private readonly coeffs = createBiquadCoefficients();
  private readonly z = new Float64Array(4); // [l1, l2, r1, r2] (Transposed Direct Form II)
  private readonly wetStep: number;
  private readonly freqAlpha: number;

  constructor(private readonly sampleRate: number) {
    this.wetStep = 1 / Math.max(1, Math.round(sampleRate * WET_RAMP_SEC));
    this.freqAlpha = 1 - Math.exp(-CHUNK / (sampleRate * FREQ_TAU_SEC));
  }

  /** Läuft der Filter noch (Typ gesetzt oder Wet-Rampe aktiv)? Sonst ist `process` ein bitgleicher Bypass. */
  get engaged(): boolean { return this.kind !== 'bypass'; }

  /** Zustand verwerfen (Bypass). */
  reset(): void { this.kind = 'bypass'; this.wet = 0; this.wetTarget = 0; this.z.fill(0); }

  /** Bearbeitet `left`/`right` in-place (Länge n). */
  process(left: Float64Array | Float32Array, right: Float64Array | Float32Array, n: number, kind: DjFilterKind, frequency: number): void {
    const wantFilter = kind !== 'bypass' && frequency > 0;
    if (wantFilter && this.kind === 'bypass') {
      // Aus dem Bypass: Typ und Frequenz direkt übernehmen, Zustand ist leer.
      this.kind = kind; this.logFreq = Math.log(frequency); this.z.fill(0);
    }
    // Typwechsel (LP↔HP): erst ausblenden, dann umschalten.
    this.wetTarget = wantFilter && kind === this.kind ? 1 : 0;
    if (this.kind === 'bypass' || (this.wet === 0 && this.wetTarget === 0)) {
      if (this.kind !== 'bypass') { this.kind = 'bypass'; this.z.fill(0); }
      return;
    }
    const targetLog = wantFilter && kind === this.kind ? Math.log(frequency) : this.logFreq;
    const c = this.coeffs, z = this.z;
    for (let start = 0; start < n; start += CHUNK) {
      this.logFreq += (targetLog - this.logFreq) * this.freqAlpha;
      djFilterCoefficients(this.kind, Math.exp(this.logFreq), this.sampleRate, c);
      const end = Math.min(n, start + CHUNK);
      for (let i = start; i < end; i++) {
        if (this.wet < this.wetTarget) this.wet = Math.min(this.wetTarget, this.wet + this.wetStep);
        else if (this.wet > this.wetTarget) this.wet = Math.max(this.wetTarget, this.wet - this.wetStep);
        const xl = left[i], xr = right[i];
        const yl = c.b0 * xl + z[0];
        z[0] = c.b1 * xl - c.a1 * yl + z[1];
        z[1] = c.b2 * xl - c.a2 * yl;
        const yr = c.b0 * xr + z[2];
        z[2] = c.b1 * xr - c.a1 * yr + z[3];
        z[3] = c.b2 * xr - c.a2 * yr;
        const w = this.wet;
        left[i] = w === 1 ? yl : xl + (yl - xl) * w;
        right[i] = w === 1 ? yr : xr + (yr - xr) * w;
      }
    }
    if (this.wet === 0 && this.wetTarget === 0) { this.kind = 'bypass'; this.z.fill(0); }
  }
}
