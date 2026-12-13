/**
 * Tempo-Modell für DJ-Deck-Fader und SYNC
 * 
 * Rechenmodell:
 * - rate = 1 + pitch × range
 * - Bereich wählbar: ±8/±16/±50 %
 * - deckBpm = trackBpm × rate
 * - rateForSync(trackBpm, masterBpm) mit Bereichs-Klemmen
 * - Umkehrung: rate → Fader-Stellung (pitch)
 */

export type PitchRange = 0.08 | 0.16 | 0.5;
/**
 * Berechnet die Rate von Pitch und Range
 * @param pitch - Pitch-Wert im Bereich -1..1
 * @param range - Pitch-Range (0.08, 0.16, 0.5)
 * @returns Rate-Wert (typischerweise 0.5..1.5)
 */
export function rateFromPitch(pitch: number, range: PitchRange = 0.08): number {
  return 1 + pitch * range;
}

