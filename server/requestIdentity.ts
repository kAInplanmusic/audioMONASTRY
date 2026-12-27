/**
 * Wer stellt diese HTTP-Anfrage?
 *
 * Der Kopf `x-session-id` ist vom Client frei wählbar. Kommt die Anfrage mit einer signierten
 * Anmeldung, gilt deshalb deren Kennung – sonst könnte sich jeder Angemeldete als Halter
 * (dropMONK, Visuals) ausgeben. Nur mit Master-Token (Skripte, Dev) bleibt der Kopf die Angabe.
 */
const verified = new WeakMap<object, string>();

/** Von der Auth-Middleware nach geprüfter Signatur gesetzt. */
export function noteVerifiedSession(req: object, subject: string): void {
  verified.set(req, subject);
}

/** Hat die Auth-Middleware für diese Anfrage eine signierte Anmeldung bestätigt? */
export const hasVerifiedSession = (req: object): boolean => verified.has(req);

/** Kollaborations-UserId des Aufrufers (dieselbe wie im Socket). */
export function requesterOf(req: { headers?: Record<string, unknown> }): string {
  return verified.get(req) || String(req.headers?.['x-session-id'] ?? '').trim();
}
