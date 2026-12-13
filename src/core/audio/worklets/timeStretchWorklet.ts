/**
 * Pitch-Hilfen für die DJ-Decks (Rate → Tonhöhenverschiebung).
 *
 * Der frühere „WSOLA“-Time-Stretch-Worklet an dieser Stelle resampelte nur
 * (Simulation 2026-12-13: +133 Cent bei Rate 1,08, 7,8 % Nullsamples) und hing
 * an keinem hörbaren Pfad; er ist entfernt. Ein echter Key Lock steht in TODO.md 2.5.
 */
/**
 * Calculates the pitch shift in cents when rate changes without key lock.
 * Formula: cents = 1200 * log2(rate)
 */
export function pitchShiftCents(rate: number): number {
  if (rate <= 0) return 0;
  return 1200 * Math.log2(rate);
}

/**
 * Calculates the resulting pitch (in semi-tones) when rate changes without key lock.
 * Positive = pitch up, Negative = pitch down
 */
export function pitchShiftSemitones(rate: number): number {
  if (rate <= 0) return 0;
  return 12 * Math.log2(rate);
}

/**
 * Converts a pitch adjustment in cents to the nearest note name.
 */
export function centsToNoteName(cents: number): string {
  const semitones = cents / 100;
  const noteNames = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  const normalized = ((semitones % 12) + 12) % 12;
  return noteNames[Math.round(normalized)];
}