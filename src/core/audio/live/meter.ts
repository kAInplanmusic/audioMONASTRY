/**
 * TODO 2.6 I3: Taktmathematik aus der Projekt-Taktart (`desk.timeSig`).
 *
 * Einzige Stelle für „wie lang ist ein Takt“. BPM zählt immer Viertel pro
 * Minute; x/8 zählt Achtel (= halbe Viertel). Rein, ohne Plattform-APIs,
 * worklet-tauglich. Ungültige Werte → 4/4 (über `timeSignatureParts`).
 * Bei 4/4 liefern alle Helfer exakt die bisherigen 4/4-Werte.
 */
import { clickGroupSize, timeSignatureParts } from './V2Metronome';

/** Viertel je gezählter Einheit: x/4 → 1, x/8 → 0,5. */
export function beatUnitQuarters(timeSignature: unknown): number {
  return timeSignatureParts(timeSignature).denominator === 8 ? 0.5 : 1;
}

/** Taktlänge in Vierteln (BPM-Schlägen): 4/4 → 4, 3/4 → 3, 6/8 → 3, 7/8 → 3,5. */
export function barLengthBeats(timeSignature: unknown): number {
  return timeSignatureParts(timeSignature).numerator * beatUnitQuarters(timeSignature);
}

/** Taktlänge in 16teln: 4/4 → 16, 3/4 → 12, 6/8 → 12, 7/8 → 14, 5/4 → 20. */
export function barLengthSixteenths(timeSignature: unknown): number {
  return barLengthBeats(timeSignature) * 4;
}

/** 16tel je gezählter Einheit: x/4 → 4, x/8 → 2. */
export function sixteenthsPerCount(timeSignature: unknown): number {
  return beatUnitQuarters(timeSignature) * 4;
}

/** Taktlänge in Sekunden (ungültiges BPM → 120). */
export function barSecondsAt(bpm: number, timeSignature: unknown): number {
  const b = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  return (60 / b) * barLengthBeats(timeSignature);
}

/**
 * 16tel-Position → Takt/Zählzeit (1-basiert). Zählzeit in der Einheit der
 * Taktart (x/8: Achtel), Bruchteile für Zwischenpositionen.
 */
export function stepToBarCount(step: number, timeSignature: unknown): { bar: number; beat: number } {
  const s = Math.max(0, step);
  const spb = barLengthSixteenths(timeSignature);
  return { bar: Math.floor(s / spb) + 1, beat: (s % spb) / sixteenthsPerCount(timeSignature) + 1 };
}

/**
 * SMF-Metaereignis 0x58, Byte „MIDI-Clocks je Metronomklick“: 24 je Viertel;
 * x/8 klickt Achtel (12), zusammengesetztes 6/8 die punktierte Viertel (36),
 * gleiche Gruppierung wie `clickGroupSize` im Metronom.
 */
export function smfClocksPerClick(timeSignature: unknown): number {
  return 24 * beatUnitQuarters(timeSignature) * clickGroupSize(timeSignature);
}

/** `[Zähler, Nenner]` für Exportformate (SMF, Stem-Manifest). */
export function timeSignatureTuple(timeSignature: unknown): [number, number] {
  const p = timeSignatureParts(timeSignature);
  return [p.numerator, p.denominator];
}
