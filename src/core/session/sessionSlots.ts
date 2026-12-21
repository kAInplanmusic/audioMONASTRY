/**
 * Feste Plätze 1–4 für Nummer und Farbe der Nutzer
 * ================================================
 * Der Server vergibt sie, damit alle Geräte dasselbe zeigen. Wer da ist, behält
 * seinen Platz; eine kurze Trennung behält ihn auch, solange niemand neu kommt.
 * Neue bekommen den niedrigsten Platz, den kein Anwesender hat (Neuladen = alte Nummer).
 */
const MAX_SLOTS = 4;

/** Ergänzt `slots` (userId → 1..4) um alle Anwesenden; in Beitrittsreihenfolge aufrufen. */
export function assignSessionSlots(slots: Map<string, number>, present: readonly string[]): Map<string, number> {
  for (const userId of present) {
    if (!userId || slots.has(userId)) continue;
    const used = new Set(present.map((id) => slots.get(id)));
    for (let n = 1; n <= MAX_SLOTS; n++) {
      if (used.has(n)) continue;
      for (const [id, slot] of slots) if (slot === n) slots.delete(id);
      slots.set(userId, n);
      break;
    }
  }
  return slots;
}
