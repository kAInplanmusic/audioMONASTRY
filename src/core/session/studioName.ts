/**
 * Name aus der Anmeldung (Betreiber 2026-12-23): reine Funktionen für Server und Browser.
 * Der Name ist nur Anzeige und Schlüssel der persönlichen Einstellungen, nie eine Berechtigung.
 */
export const STUDIO_NAME_COOKIE = 'studio-name';
const MAX_NAME_LENGTH = 24;

/** Steuer-, Richtungs- und unsichtbare Zeichen weg, Leerraum zusammengefasst, höchstens 24 Zeichen. */
export function cleanStudioName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.slice(0, 200).normalize('NFC').replace(/[\p{C}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...text].slice(0, MAX_NAME_LENGTH).join('').trim();
}

export function studioNameFromCookies(cookies: unknown): string {
  const raw = typeof cookies === 'string' ? /(?:^|;\s*)studio-name=([^;]*)/.exec(cookies)?.[1] : undefined;
  if (!raw) return '';
  try { return cleanStudioName(decodeURIComponent(raw)); } catch { return ''; }
}
