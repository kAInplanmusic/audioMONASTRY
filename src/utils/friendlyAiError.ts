/**
 * Antwort einer eingeschalteten KI, die gerade nicht liefern kann (Pod weg, ausgelastet, Auftrag gescheitert).
 * Dann zeigt die Oberfläche den Fehler und ersetzt das Ergebnis nicht still durch lokale Synthese
 * (Betreiber 2026-12-26). Ohne eingerichtete oder bei ausgeschalteter KI gilt der lokale Weg weiter.
 */
export function isAiServiceFailure(status: number, body: string): boolean {
  return status === 429 || status === 502 || status === 504 || /POD_UNAVAILABLE/.test(body);
}

/** Fehler nach `isAiServiceFailure`; Aufrufer mit lokalem Rückfall reichen ihn weiter. */
export class AiServiceFailure extends Error {}

/** KI-Fehler für die Oberfläche: ein kurzer Satz statt Rohantwort; Details bleiben im Serverlog. */
export function friendlyAiError(raw: string): string {
  const text = raw.replace(/^Fehler:\s*/i, '');
  const unpriced = [...text.matchAll(/Preis für Pod ([a-z-]+) fehlt/g)].map((m) => m[1]);
  if (unpriced.length > 0) return `KI startet nicht: Für ${unpriced.join(', ')} ist kein Stundenpreis hinterlegt.`;
  if (/Preis für Pod|VAST_POD_EUR_PER_HOUR/.test(text)) return 'KI startet nicht: Für diese Rolle ist kein Stundenpreis hinterlegt.';
  const absent = /Rolle ([a-z-]+) ist nicht gestartet/.exec(text)?.[1];
  if (absent) return `KI-Server ${absent} ist nicht gestartet.`;
  if (/AI_MAX_AI_EUR_PER_HOUR|AI-Budget/.test(text)) return 'KI startet nicht: Das Stundenbudget wäre überschritten.';
  if (/VAST_POD_URL|VAST_|nicht konfiguriert|NO_PROVIDER/.test(text)) return 'KI-Server für diese Aufgabe ist nicht gestartet.';
  if (/POD_UNAVAILABLE/.test(text)) return 'KI-Server für diese Aufgabe ist nicht erreichbar. Bitte gleich noch einmal versuchen.';
  if (/AI_DISABLED/.test(text)) return 'KI ist ausgeschaltet.';
  const status = /HTTP (\d{3})/.exec(text)?.[1];
  if (status === '401' || status === '403') return `KI-Dienst hat den Zugriff abgelehnt (${status}).`;
  if (status === '429') return 'KI-Dienst ist ausgelastet, bitte gleich noch einmal versuchen.';
  if (status && Number(status) >= 500) return `KI-Dienst antwortet nicht (${status}).`;
  if (/timeout|aborted/i.test(text)) return 'KI-Dienst hat nicht rechtzeitig geantwortet.';
  return text.split('{')[0].trim().slice(0, 140) || 'KI-Fehler ohne Beschreibung.';
}
