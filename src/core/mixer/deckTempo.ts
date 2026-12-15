/**
 * Tempo-Modell für DJ-Deck-Fader und SYNC (rein, ohne Seiteneffekte)
 *
 * Rechenmodell:
 * - rate = 1 + pitch × range, pitch -1..1
 * - Bereich wählbar: ±8/±16/±50 %
 * - deckBpm = trackBpm × rate
 * - rateForSync(trackBpm, masterBpm) mit Klemmen auf den Bereich
 * - Umkehrung: rate → Fader-Stellung (pitch)
 * - Phase: Zielposition, die das Deck auf den Takt des Masters legt
 */
import { barLengthBeats } from '../audio/live/meter';

export type PitchRange = 0.08 | 0.16 | 0.5;

/** Wählbare Bereiche des Tempo-Faders. */
export const PITCH_RANGES: readonly PitchRange[] = [0.08, 0.16, 0.5];
export const DEFAULT_PITCH_RANGE: PitchRange = 0.08;

const clampUnit = (v: number): number => (Number.isFinite(v) ? Math.max(-1, Math.min(1, v)) : 0);

/** Fader-Stellung (-1..1) → Rate. Außerhalb geklemmt, ungültig = Mitte. */
export function rateFromPitch(pitch: number, range: PitchRange = DEFAULT_PITCH_RANGE): number {
  return 1 + clampUnit(pitch) * range;
}

/** Rate → Fader-Stellung (-1..1), geklemmt auf den Bereich. */
export function pitchFromRate(rate: number, range: PitchRange = DEFAULT_PITCH_RANGE): number {
  if (!Number.isFinite(rate)) return 0;
  return clampUnit((rate - 1) / range);
}

/** Deck-BPM = Titel-BPM × Rate (0, wenn die Titel-BPM unbekannt ist). */
export function deckBpm(trackBpm: number, rate: number): number {
  if (!(trackBpm > 0) || !Number.isFinite(rate)) return 0;
  return trackBpm * rate;
}

/** Fader-Anzeige in Prozent (z. B. +4.0). */
export function pitchPercent(pitch: number, range: PitchRange = DEFAULT_PITCH_RANGE): number {
  return clampUnit(pitch) * range * 100;
}

/**
 * Rate, die das Deck auf die Master-BPM bringt, geklemmt auf 1 ± range.
 * Ungültige BPM → 1 (Deck bleibt unverändert).
 */
export function rateForSync(trackBpm: number, masterBpm: number, range: PitchRange = DEFAULT_PITCH_RANGE): number {
  if (!(trackBpm > 0) || !(masterBpm > 0) || !Number.isFinite(trackBpm) || !Number.isFinite(masterBpm)) return 1;
  return Math.max(1 - range, Math.min(1 + range, masterBpm / trackBpm));
}

export interface SyncResult {
  rate: number;
  pitch: number;
  deckBpm: number;
  /** false, wenn die Master-BPM außerhalb des Fader-Bereichs liegt (Rate geklemmt). */
  inRange: boolean;
}

/** SYNC komplett: Rate, Fader-Stellung, resultierende Deck-BPM. */
export function calculateSync(trackBpm: number, masterBpm: number, range: PitchRange = DEFAULT_PITCH_RANGE): SyncResult {
  const rate = rateForSync(trackBpm, masterBpm, range);
  const bpm = deckBpm(trackBpm, rate);
  return {
    rate,
    pitch: pitchFromRate(rate, range),
    deckBpm: bpm,
    inRange: bpm > 0 && Math.abs(bpm - masterBpm) < 1e-6,
  };
}

export interface PhaseSyncInput {
  /** Deck-Position im Titel (s). */
  deckPosition: number;
  /** Titel-BPM (Beatgrid). */
  trackBpm: number;
  /** Erster Beat im Titel (s), aus dem Beatgrid. */
  firstBeatSec: number;
  /** Schläge pro Takt (Beatgrid); gilt nur ohne `timeSignature`. */
  beatsPerBar: number;
  /**
   * TODO 2.6 I3: Projekt-Taktart (`desk.timeSig`). Gesetzt bestimmt sie die
   * Taktlänge in Vierteln (6/8 → 3, 7/8 → 3,5) für „nächster Takt“.
   */
  timeSignature?: unknown;
  /** Position des Master-Transports (s); Takt 1 beginnt bei 0. */
  masterSeconds: number;
  masterBpm: number;
}

/**
 * Zielposition im Titel, bei der die Taktphase des Decks der des Masters
 * entspricht; es wird der nächstgelegene Takt gewählt (Sprung höchstens
 * ein halber Takt). `null` bei ungültigen Eingaben.
 */
export function phaseSyncPosition(p: PhaseSyncInput): number | null {
  const { deckPosition, trackBpm, firstBeatSec, masterSeconds, masterBpm } = p;
  const beatsPerBar = p.timeSignature !== undefined ? barLengthBeats(p.timeSignature) : p.beatsPerBar;
  if (![deckPosition, trackBpm, firstBeatSec, masterSeconds, masterBpm].every(Number.isFinite)) return null;
  if (!(trackBpm > 0) || !(masterBpm > 0) || !(beatsPerBar >= 1)) return null;
  const mod = (a: number, n: number) => ((a % n) + n) % n;
  const deckPhase = mod(((deckPosition - firstBeatSec) * trackBpm) / 60, beatsPerBar);
  const masterPhase = mod((masterSeconds * masterBpm) / 60, beatsPerBar);
  let diff = masterPhase - deckPhase;
  if (diff >= beatsPerBar / 2) diff -= beatsPerBar;
  if (diff < -beatsPerBar / 2) diff += beatsPerBar;
  return Math.max(0, deckPosition + (diff * 60) / trackBpm);
}
