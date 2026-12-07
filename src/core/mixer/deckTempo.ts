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

export type PitchRange = 0.08 | 0.16 | 0.5; // ±8%, ±16%, ±50%

/** Konstanten für Pitch-Ranges */
export const PITCH_RANGES: Record<string, PitchRange> = {
  narrow: 0.08,  // ±8%
  wide: 0.16,   // ±16%
  extreme: 0.5  // ±50%
};

/**
 * Berechnet die Rate von Pitch und Range
 * @param pitch - Pitch-Wert im Bereich -1..1
 * @param range - Pitch-Range (0.08, 0.16, 0.5)
 * @returns Rate-Wert (typischerweise 0.5..1.5)
 */
export function rateFromPitch(pitch: number, range: PitchRange = 0.08): number {
  return 1 + pitch * range;
}

/**
 * Berechnet den Pitch von Rate und Range
 * @param rate - Rate-Wert
 * @param range - Pitch-Range (0.08, 0.16, 0.5)
 * @returns Pitch-Wert im Bereich -1..1
 */
export function pitchFromRate(rate: number, range: PitchRange = 0.08): number {
  return (rate - 1) / range;
}

/**
 * Berechnet die Deck-BPM von Track-BPM und Rate
 * @param trackBpm - Ursprüngliche BPM des Tracks
 * @param rate - Rate-Wert
 * @returns Deck-BPM
 */
export function deckBpmFromRate(trackBpm: number, rate: number): number {
  return trackBpm * rate;
}

/**
 * Berechnet die Rate für Sync mit Master-BPM
 * Mit Klemmen auf den Bereich [-1, 1] und dem Pitch-Range
 * @param trackBpm - BPM des Tracks
 * @param masterBpm - Master-BPM
 * @param range - Pitch-Range
 * @returns Rate-Wert für Sync
 */
export function rateForSync(
  trackBpm: number,
  masterBpm: number,
  range: PitchRange = 0.08
): number {
  const rawRate = masterBpm / trackBpm;
  const pitch = pitchFromRate(rawRate, range);
  // Klemmen auf Pitch-Bereich [-1, 1]
  const clampedPitch = Math.max(-1, Math.min(1, pitch));
  return rateFromPitch(clampedPitch, range);
}

/**
 * Berechnet den Pitch für Sync, geklemmt auf [-1, 1]
 * @param trackBpm - BPM des Tracks
 * @param masterBpm - Master-BPM
 * @param range - Pitch-Range
 * @returns Pitch-Wert für SYNC
 */
export function pitchForSync(
  trackBpm: number,
  masterBpm: number,
  range: PitchRange = 0.08
): number {
  const rawRate = masterBpm / trackBpm;
  const pitch = pitchFromRate(rawRate, range);
  return Math.max(-1, Math.min(1, pitch));
}

/**
 * Normalisiert Pitch auf den Bereich [-1, 1]
 * @param pitch - Eingabe-Pitch
 * @param range - Aktueller Pitch-Range
 * @returns Normalisierter Pitch
 */
export function normalizePitch(pitch: number, range: PitchRange = 0.08): number {
  // Erstmal Klemmen
  let p = Math.max(-1, Math.min(1, pitch));
  // Dann für extreme Ranges ggf. zurückklammern
  const maxRate = 1 + range;
  const minRate = 1 - range;
  const rate = rateFromPitch(p, range);
  if (rate > maxRate) p = 1;
  if (rate < minRate) p = -1;
  return p;
}

/**
 * Berechnet die Phasenverschiebung in Beats für Jogwheel/Nudge
 * @param rate - Aktuelle Rate
 * @param bpm - BPM des Tracks
 * @param nudgePercent - Nudge-Intensität (±0.01 für ±1%)
 * @returns Phasenverschiebung in Sekunden
 */
export function nudgePhase(rate: number, bpm: number, nudgePercent: number = 0.01): number {
  // Nudge ändert die Rate kurzzeitig
  const durationBeats = 1; // 1 Beat
  const durationSeconds = 60 / bpm;
  // Phasenverschiebung = Rate-änderung × Zeit
  return durationSeconds * nudgePercent;
}

/**
 * Synchronisiert die Pitch von Deck zu Master
 * Gibt die Deck-BPM zurück
 */
export interface SyncResult {
  rate: number;
  pitch: number;
  deckBpm: number;
  phaseOffsetBeats: number;
}

/**
 * Berechnet Sync-Ergebnis für ein Deck
 */
export function calculateSync(
  trackBpm: number,
  masterBpm: number,
  currentBeat: number,
  masterBeat: number,
  range: PitchRange = 0.08
): SyncResult {
  const rate = rateForSync(trackBpm, masterBpm, range);
  const pitch = pitchForSync(trackBpm, masterBpm, range);
  const deckBpm = deckBpmFromRate(trackBpm, rate);
  
  // Phasenverschiebung zum nächsten Takt berechnen
  const beatDiff = masterBeat - currentBeat;
  const phaseOffsetBeats = Math.abs(beatDiff) % 1;
  
  return {
    rate,
    pitch,
    deckBpm,
    phaseOffsetBeats
  };
}