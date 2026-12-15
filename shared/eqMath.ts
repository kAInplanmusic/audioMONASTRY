/**
 * audioMONASTRY · gemeinsame EQ-Mathematik (TODO 2.4 Paket B)
 * ==========================================================
 * RBJ-Biquad-Koeffizienten (Audio-EQ-Cookbook), Betragsfrequenzgang einer
 * Bandkette, Klemmen der Bandparameter, Stabilitätsprüfung und Vorpegel-
 * Empfehlung. Von Browser (Worklet, Oberfläche) und Backend nutzbar:
 * keine DOM-/Node-Abhängigkeit, nur `shared/eqBands`.
 *
 * Koeffizienten sind auf a0 = 1 normiert und werden als [b0, b1, b2, a1, a2]
 * geschrieben. `writeBiquadCoefficients` schreibt in ein vorhandenes Array
 * (allokationsfrei, für den Audio-Pfad) und klemmt NICHT – Aufrufer klemmen
 * vorher mit `clampEqFreq`/`clampEqQ`/`clampEqGain` oder eigenen Grenzen.
 */
import { EQ_CHANNEL_MODES, EQ_GAIN_MAX_DB, EQ_GAIN_MIN_DB, eqStageCount, type EqBandType, type EqChannelMode } from './eqBands';

/** Alle Biquad-Typen = wählbare Bandtypen der SSOT (TODO 2.4 C2). */
export type BiquadFilterType = EqBandType;

/** [b0, b1, b2, a1, a2], normiert auf a0 = 1. */
export type BiquadCoeffs = [number, number, number, number, number];

export interface EqBandParams {
  type: BiquadFilterType;
  freq: number;
  q: number;
  gainDb: number;
  /** TODO 2.4 C2: Steilheit der Cuts (12/24/36/48 dB/Okt.); fehlend = 12. */
  slope?: number;
  /** TODO 2.4 C4: Glocke als „matched“-Entwurf (Vicanek) statt RBJ; fehlend = RBJ (bitgleich). */
  matched?: boolean;
}

export const EQ_FREQ_MIN_HZ = 20;
export const EQ_Q_MIN = 0.1;
export const EQ_Q_MAX = 18;

/** Frequenz auf [20 Hz, knapp unter Nyquist] klemmen; nicht endlich -> 1 kHz. */
export function clampEqFreq(freq: number, sampleRate: number): number {
  const nyquist = sampleRate / 2;
  const max = nyquist * 0.999;
  const f = Number.isFinite(freq) ? freq : 1000;
  return Math.min(max, Math.max(Math.min(EQ_FREQ_MIN_HZ, max), f));
}

/** Q auf [0.1, 18]; nicht endlich, null oder negativ -> Fallback (Standard 0.707). */
export function clampEqQ(q: number, fallback = Math.SQRT1_2): number {
  if (!Number.isFinite(q) || q <= 0) return fallback;
  return Math.min(EQ_Q_MAX, Math.max(EQ_Q_MIN, q));
}

/** Gain auf die SSOT-Grenzen (±24 dB); nicht endlich -> 0 dB. */
export function clampEqGain(gainDb: number): number {
  if (!Number.isFinite(gainDb)) return 0;
  return Math.min(EQ_GAIN_MAX_DB, Math.max(EQ_GAIN_MIN_DB, gainDb));
}

/**
 * RBJ-Koeffizienten in `out` schreiben (out[0..4] = b0, b1, b2, a1, a2).
 * Die Rechenausdrücke entsprechen exakt denen des bisherigen eqProcessor-
 * Worklets, damit dessen Ausgabe bitgleich bleibt.
 */
export function writeBiquadCoefficients(
  type: BiquadFilterType,
  freq: number,
  gainDb: number,
  q: number,
  sampleRate: number,
  out: { [i: number]: number },
  matched = false,
): void {
  if (matched && type === 'peaking') { writeMatchedPeaking(freq, gainDb, q, sampleRate, out); return; }
  const w = 2 * Math.PI * freq / sampleRate;
  const cw = Math.cos(w);
  const sn = Math.sin(w);
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
  switch (type) {
    case 'highpass':
    case 'lowpass': {
      const high = type === 'highpass';
      const alpha = sn / (2 * q);
      const cwTerm = high ? cw : -cw;
      b0 = (1 + cwTerm) / 2; b1 = (high ? -1 : 1) * (1 + cwTerm); b2 = b0;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    }
    case 'lowshelf':
    case 'highshelf': {
      const low = type === 'lowshelf';
      const a = Math.pow(10, gainDb / 40);
      const alpha = sn / 2 * Math.sqrt((a + 1 / a) * (1 / q - 1) + 2);
      const twoSA = 2 * Math.sqrt(a) * alpha;
      const sign = low ? -1 : 1;
      b0 = a * ((a + 1) + sign * (a - 1) * cw + twoSA);
      b1 = low ? 2 * a * ((a - 1) - (a + 1) * cw) : -2 * a * ((a - 1) + (a + 1) * cw);
      b2 = a * ((a + 1) + sign * (a - 1) * cw - twoSA);
      a0 = (a + 1) - sign * (a - 1) * cw + twoSA;
      a1 = low ? -2 * ((a - 1) + (a + 1) * cw) : 2 * ((a - 1) - (a + 1) * cw);
      a2 = (a + 1) - sign * (a - 1) * cw - twoSA;
      break;
    }
    case 'notch': {
      const alpha = sn / (2 * q);
      b0 = 1; b1 = -2 * cw; b2 = 1;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    }
    case 'bandpass': {
      // Konstante 0-dB-Spitze (Cookbook "BPF, constant 0 dB peak gain").
      const alpha = sn / (2 * q);
      b0 = alpha; b1 = 0; b2 = -alpha;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    }
    case 'allpass': {
      const alpha = sn / (2 * q);
      b0 = 1 - alpha; b1 = -2 * cw; b2 = 1 + alpha;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    }
    case 'tilt': {
      // TODO 2.4 C2: Tilt = RBJ-High-Shelf mit Gain g, um 1/A skaliert:
      // tiefe Frequenzen −g/2 dB, hohe +g/2 dB, Drehpunkt (freq) 0 dB.
      const a = Math.pow(10, gainDb / 40);
      const alpha = sn / 2 * Math.sqrt((a + 1 / a) * (1 / q - 1) + 2);
      const twoSA = 2 * Math.sqrt(a) * alpha;
      b0 = ((a + 1) + (a - 1) * cw + twoSA);
      b1 = -2 * ((a - 1) + (a + 1) * cw);
      b2 = ((a + 1) + (a - 1) * cw - twoSA);
      a0 = (a + 1) - (a - 1) * cw + twoSA;
      a1 = 2 * ((a - 1) - (a + 1) * cw);
      a2 = (a + 1) - (a - 1) * cw - twoSA;
      break;
    }
    default: { // peaking
      const a = Math.pow(10, gainDb / 40);
      const alpha = sn / (2 * q);
      b0 = 1 + alpha * a; b1 = -2 * cw; b2 = 1 - alpha * a;
      a0 = 1 + alpha / a; a1 = -2 * cw; a2 = 1 - alpha / a;
    }
  }
  out[0] = b0 / a0;
  out[1] = b1 / a0;
  out[2] = b2 / a0;
  out[3] = a1 / a0;
  out[4] = a2 / a0;
}

/**
 * TODO 2.4 C4: Glocke nach M. Vicanek, „Matched Second Order Digital Filters“ (2016).
 * Pole wie das analoge Vorbild (Impulsinvarianz), Zähler so, dass der Betrag bei
 * DC, bei f0 und bei Nyquist dem analogen RBJ-Prototyp (s² + s·A/Q + 1)/(s² + s/(A·Q) + 1)
 * entspricht – kein „Cramping“ nahe Nyquist, keine Latenz, kein Oversampling.
 * Gemessen (Test `tests/eqCrampingC4.test.ts`) auch bei 20 Hz/Q 18 genauer als RBJ.
 * 0 dB bleibt RBJ (exakt flach). Allokationsfrei.
 */
function writeMatchedPeaking(freq: number, gainDb: number, q: number, sampleRate: number, out: { [i: number]: number }): void {
  if (gainDb === 0) { writeBiquadCoefficients('peaking', freq, gainDb, q, sampleRate, out); return; }
  const g = Math.pow(10, gainDb / 20);
  const w0 = 2 * Math.PI * freq / sampleRate;
  const zeta = 1 / (2 * q * Math.sqrt(g));
  const e = Math.exp(-zeta * w0);
  const a1 = zeta <= 1 ? -2 * e * Math.cos(Math.sqrt(1 - zeta * zeta) * w0) : -2 * e * Math.cosh(Math.sqrt(zeta * zeta - 1) * w0);
  const a2 = e * e;
  const A0 = (1 + a1 + a2) * (1 + a1 + a2);
  const A1 = (1 - a1 + a2) * (1 - a1 + a2);
  const A2 = -4 * a2;
  const s = Math.sin(w0 / 2);
  const p1 = s * s;
  const p0 = 1 - p1;
  const p2 = 4 * p0 * p1;
  const r1 = (A0 * p0 + A1 * p1 + A2 * p2) * g * g;
  const r2 = (-A0 + A1 + 4 * (p0 - p1) * A2) * g * g;
  const B0 = A0;
  const B2 = (r1 - r2 * p1 - B0) / (4 * p1 * p1);
  const B1 = r2 + B0 + 4 * (p1 - p0) * B2;
  const sB0 = Math.sqrt(B0);
  const sB1 = Math.sqrt(Math.max(0, B1));
  const W = 0.5 * (sB0 + sB1);
  const b0 = 0.5 * (W + Math.sqrt(Math.max(0, W * W + B2)));
  out[0] = b0;
  out[1] = 0.5 * (sB0 - sB1);
  out[2] = -B2 / (4 * b0);
  out[3] = a1;
  out[4] = a2;
}

/**
 * Shelves nutzen q als Steilheit S; über S_max wird die Wurzel negativ (NaN)
 * bzw. die Pole liegen auf dem Einheitskreis. Reserve 0.01 im Wurzelargument.
 * Andere Typen: q unverändert. Allokationsfrei (auch im Audio-Pfad nutzbar).
 */
export function clampShelfSlope(type: BiquadFilterType, q: number, gainDb: number): number {
  if (type !== 'lowshelf' && type !== 'highshelf' && type !== 'tilt') return q;
  const a = Math.pow(10, gainDb / 40);
  const k = 1 - (2 - 0.01) / (a + 1 / a);
  return k > 0 ? Math.min(q, 1 / k) : q;
}

/**
 * TODO 2.4 C2: Güte der Stufe `stage` (0-basiert) einer Cut-Kaskade aus
 * `stages` Biquads. Eine Stufe (12 dB/Okt.): die Band-Güte `q` (wie bisher).
 * Mehrere Stufen: Butterworth-Güten der Ordnung 2n,
 * Q_k = 1 / (2·cos((2k+1)·π / (4n))) – maximal flacher Durchlass, Flanke n·12 dB/Okt.
 */
export function cutStageQ(stages: number, stage: number, q: number): number {
  if (stages <= 1) return q;
  return 1 / (2 * Math.cos(((2 * stage + 1) * Math.PI) / (4 * stages)));
}

/**
 * Alle Stufen eines Bands in `outs[0..n-1]` schreiben (Parameter bereits
 * geklemmt). Rückgabe: Stufenzahl n (Cuts: Steilheit/12, sonst 1).
 * Allokationsfrei; `outs` muss `EQ_MAX_CASCADE` Einträge haben.
 */
export function writeBandStages(
  type: BiquadFilterType,
  freq: number,
  gainDb: number,
  q: number,
  slope: number,
  sampleRate: number,
  outs: ArrayLike<{ [i: number]: number }>,
  matched = false,
): number {
  const n = eqStageCount(type, slope);
  for (let k = 0; k < n; k++) writeBiquadCoefficients(type, freq, gainDb, cutStageQ(n, k, q), sampleRate, outs[k], matched);
  return n;
}

/** Koeffizienten aller Stufen eines Bands (geklemmt, neue Arrays; nicht für den Audio-Pfad). */
export function bandStageCoefficients(band: EqBandParams, sampleRate: number): BiquadCoeffs[] {
  const n = eqStageCount(band.type, band.slope ?? 12);
  const outs: BiquadCoeffs[] = [];
  for (let k = 0; k < n; k++) outs.push([1, 0, 0, 0, 0]);
  const gainDb = clampEqGain(band.gainDb);
  const q = clampShelfSlope(band.type, clampEqQ(band.q), gainDb);
  writeBandStages(band.type, clampEqFreq(band.freq, sampleRate), gainDb, q, band.slope ?? 12, sampleRate, outs, band.matched === true);
  return outs;
}

/** Koeffizienten mit geklemmten Parametern als neues Array (nicht für den Audio-Pfad). */
export function biquadCoefficients(band: EqBandParams, sampleRate: number): BiquadCoeffs {
  const out: BiquadCoeffs = [1, 0, 0, 0, 0];
  const gainDb = clampEqGain(band.gainDb);
  const q = clampShelfSlope(band.type, clampEqQ(band.q), gainDb);
  writeBiquadCoefficients(band.type, clampEqFreq(band.freq, sampleRate), gainDb, q, sampleRate, out, band.matched === true);
  return out;
}

/**
 * Stabil, wenn alle Werte endlich und beide Pole strikt im Einheitskreis
 * liegen (Stabilitätsdreieck: |a2| < 1 und |a1| < 1 + a2).
 */
export function isStableBiquad(co: ArrayLike<number>): boolean {
  if (!co || co.length < 5) return false;
  for (let i = 0; i < 5; i++) if (!Number.isFinite(co[i])) return false;
  const a1 = co[3];
  const a2 = co[4];
  return Math.abs(a2) < 1 && Math.abs(a1) < 1 + a2;
}

/**
 * TODO 2.4 B: Wie `writeBandStages`, aber erst in `scratch` gerechnet; nur wenn
 * alle Stufen `isStableBiquad` erfüllen, werden sie nach `outs` übernommen.
 * Rückgabe: Stufenzahl, oder −1 = instabiler Satz verworfen (`outs` behält den
 * letzten stabilen Satz). Allokationsfrei (Scratch vorab anlegen).
 */
export function writeBandStagesStable(
  type: BiquadFilterType,
  freq: number,
  gainDb: number,
  q: number,
  slope: number,
  sampleRate: number,
  outs: ArrayLike<{ [i: number]: number }>,
  scratch: ArrayLike<{ [i: number]: number; length: number }>,
  matched = false,
): number {
  const n = writeBandStages(type, freq, gainDb, q, slope, sampleRate, scratch, matched);
  for (let k = 0; k < n; k++) if (!isStableBiquad(scratch[k])) return -1;
  for (let k = 0; k < n; k++) for (let i = 0; i < 5; i++) outs[k][i] = scratch[k][i];
  return n;
}

/** Betrag |H(e^jw)| eines Biquads bei `freq`. */
export function biquadMagnitude(co: ArrayLike<number>, freq: number, sampleRate: number): number {
  const w = 2 * Math.PI * freq / sampleRate;
  const c1 = Math.cos(w), s1 = Math.sin(w);
  const c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
  const nr = co[0] + co[1] * c1 + co[2] * c2;
  const ni = -(co[1] * s1 + co[2] * s2);
  const dr = 1 + co[3] * c1 + co[4] * c2;
  const di = -(co[3] * s1 + co[4] * s2);
  return Math.sqrt((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** Linearer Betrag einer Bandkette (Produkt der Einzelbeträge) bei `freq`. */
export function chainMagnitude(bands: readonly EqBandParams[], freq: number, sampleRate: number): number {
  let m = 1;
  for (const band of bands) {
    for (const co of bandStageCoefficients(band, sampleRate)) m *= biquadMagnitude(co, freq, sampleRate);
  }
  return m;
}

/** Logarithmisches Frequenzraster [20 Hz, knapp unter Nyquist]. */
export function logFrequencyGrid(sampleRate: number, points = 512): number[] {
  const lo = EQ_FREQ_MIN_HZ;
  const hi = sampleRate / 2 * 0.999;
  const out: number[] = [];
  for (let i = 0; i < points; i++) out.push(lo * Math.pow(hi / lo, i / (points - 1)));
  return out;
}

/** Betragsfrequenzgang der Kette in dB auf einem Raster. */
export function chainResponseDb(
  bands: readonly EqBandParams[],
  freqs: readonly number[],
  sampleRate: number,
): number[] {
  const cos = bands.flatMap((b) => bandStageCoefficients(b, sampleRate));
  return freqs.map((f) => {
    let m = 1;
    for (const co of cos) m *= biquadMagnitude(co, f, sampleRate);
    return 20 * Math.log10(m);
  });
}

/**
 * Vorpegel-Empfehlung: maximaler Gewinn der Kette (dB, auf dichtem Log-Raster)
 * plus Reserve, als negativer Wert. Ohne Anhebung 0 dB.
 */
export function recommendPreamp(
  bands: readonly EqBandParams[],
  sampleRate: number,
  headroomDb = 0,
): { maxGainDb: number; preampDb: number } {
  const grid = logFrequencyGrid(sampleRate, 2048);
  // Bandmitten zusätzlich prüfen, damit schmale Spitzen nicht zwischen Rasterpunkte fallen.
  for (const b of bands) grid.push(clampEqFreq(b.freq, sampleRate));
  const db = chainResponseDb(bands, grid, sampleRate);
  let maxGainDb = -Infinity;
  for (const v of db) if (v > maxGainDb) maxGainDb = v;
  if (!Number.isFinite(maxGainDb)) maxGainDb = 0;
  const preampDb = maxGainDb > 0 ? -(maxGainDb + Math.max(0, headroomDb)) : 0;
  return { maxGainDb, preampDb };
}

/** TODO 2.4 C6: höchste zulässige Spitzenanhebung beim Laden fremder Kurven (dB, inkl. Vorpegel). */
export const EQ_SAFE_START_PEAK_DB = 6;
/** TODO 2.4 C6: höchster zulässiger geschätzter Pegelanstieg (dB, Leistungsmittel 20 Hz–20 kHz). */
export const EQ_SAFE_START_RISE_DB = 3;

/**
 * TODO 2.4 C6: Sicherheitsstart für eine geladene fremde Kurve. Spitze = größte
 * Anhebung der Kette plus Vorpegel; Pegelanstieg = Leistungsmittel des Betrags
 * auf einem Log-Raster 20 Hz–20 kHz (rosa-ähnliche Gewichtung) plus Vorpegel.
 * Ergebnis ≤ 0 dB: Absenkung um den größeren Überschuss, auf 0,1 dB nach unten
 * gerundet und auf −24 dB begrenzt; 0 = normal laden.
 */
export function eqSafeStartDb(
  bands: readonly EqBandParams[],
  preampDb: number,
  sampleRate: number,
): { safeStartDb: number; peakDb: number; riseDb: number } {
  const pre = Number.isFinite(preampDb) ? preampDb : 0;
  const peak = recommendPreamp(bands, sampleRate).maxGainDb + pre;
  const hi = Math.min(20000, sampleRate / 2 * 0.999);
  const grid: number[] = [];
  for (let i = 0; i < 256; i++) grid.push(EQ_FREQ_MIN_HZ * Math.pow(hi / EQ_FREQ_MIN_HZ, i / 255));
  let power = 0;
  for (const db of chainResponseDb(bands, grid, sampleRate)) power += Math.pow(10, db / 10);
  const rise = 10 * Math.log10(power / grid.length) + pre;
  const excess = Math.max(peak - EQ_SAFE_START_PEAK_DB, rise - EQ_SAFE_START_RISE_DB, 0);
  const safe = excess > 0 ? Math.max(-24, -Math.ceil(excess * 10 - 1e-9) / 10) : 0;
  return { safeStartDb: safe, peakDb: peak, riseDb: rise };
}

// ---------------------------------------------------------------------------
// TODO 2.4 C3: Kanalmodus je Band (Stereo / Mid / Side / Links / Rechts)
// ---------------------------------------------------------------------------

/** Codes im Audio-Pfad (= Index in `EQ_CHANNEL_MODES`). */
export const EQ_CH_STEREO = 0;
export const EQ_CH_MID = 1;
export const EQ_CH_SIDE = 2;
export const EQ_CH_LEFT = 3;
export const EQ_CH_RIGHT = 4;

/** Kanalmodus → Code (unbekannt = Stereo). */
export function eqChannelCode(mode: EqChannelMode | string | undefined): number {
  const i = (EQ_CHANNEL_MODES as readonly string[]).indexOf(mode as string);
  return i < 0 ? EQ_CH_STEREO : i;
}

/**
 * Signal, das ein Band im Modus `code` (≠ Stereo) filtert:
 * Mid M = (L+R)/2, Side S = (L−R)/2, Links L, Rechts R.
 */
export function eqChannelIn(code: number, l: number, r: number): number {
  if (code === EQ_CH_MID) return (l + r) * 0.5;
  if (code === EQ_CH_SIDE) return (l - r) * 0.5;
  if (code === EQ_CH_RIGHT) return r;
  return l;
}

/**
 * Gefiltertes Signal `y` zurück nach L/R (`out[0]`, `out[1]`):
 * Mid: L = y + S, R = y − S; Side: L = M + y, R = M − y; Links/Rechts ersetzen
 * nur ihren Kanal. Allokationsfrei.
 */
export function eqChannelOut(code: number, l: number, r: number, y: number, out: { [i: number]: number }): void {
  if (code === EQ_CH_MID) {
    const side = (l - r) * 0.5;
    out[0] = y + side; out[1] = y - side;
  } else if (code === EQ_CH_SIDE) {
    const mid = (l + r) * 0.5;
    out[0] = mid + y; out[1] = mid - y;
  } else if (code === EQ_CH_RIGHT) {
    out[0] = l; out[1] = y;
  } else {
    out[0] = y; out[1] = r;
  }
}
