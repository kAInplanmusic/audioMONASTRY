/**
 * audioMONASTRY · gespeicherte Musikanalyse je Sample (TODO G5).
 *
 * Die Analyse (BPM, Beatgrid, Tonart/Camelot, kompakte Wellenform) wird einmal
 * pro Sample gerechnet und im serverseitigen Studio-Speicher der Session neben
 * dem Bibliothekseintrag abgelegt. Alle Session-Mitglieder lesen denselben
 * Eintrag (Vorladen über /api/store, Änderungen über `store-update`). Neu
 * gerechnet wird nur, wenn der Eintrag fehlt oder `version` veraltet ist.
 *
 * Client (Schreiben) und Server (`AuthoritativeSession.storeSet`) prüfen mit
 * derselben Funktion; nichts landet auf dem Gerät.
 */

/** Bei Änderung des Verfahrens erhöhen – ältere Einträge werden neu gerechnet. */
export const TRACK_ANALYSIS_VERSION = 2; // 2: Tempo ab 120 BPM nicht mehr halbiert
export const TRACK_ANALYSIS_KEY_PREFIX = 'am_track_analysis:';
export const TRACK_ANALYSIS_MAX_CHARS = 96 * 1024;
export const TRACK_ANALYSIS_MAX_BEATS = 8192;
export const TRACK_ANALYSIS_PEAKS = 512;
const MAX_URL_CHARS = 2048;

export interface StoredTrackAnalysis {
  version: number;
  url: string;
  bpm: number;
  /** Zeitstempel je Beat in Sekunden, aufsteigend. */
  beats: number[];
  key: string;
  camelot: string;
  energy: number;
  danceability: number;
  loudness: number;
  duration: number;
  flux: number;
  /** Kompakte Wellenform: Spitzenwerte 0..255, gleichmäßig über die Dauer. */
  peaks: number[];
}

/** FNV-1a (zweimal 32 Bit) → 16 Hex-Zeichen; die URL steht zusätzlich im Eintrag. */
function hashUrl(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ url.length;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function trackAnalysisStoreKey(url: string): string {
  return `${TRACK_ANALYSIS_KEY_PREFIX}${hashUrl(url)}`;
}

export function isTrackAnalysisKey(key: string): boolean {
  return key.startsWith(TRACK_ANALYSIS_KEY_PREFIX);
}

const KEY_RE = /^[A-G](#|b)?m?$/;
const CAMELOT_RE = /^(1[0-2]|[1-9])[AB]$/;
const fin = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;

/** Prüft Form, Wertebereiche und Größe; gibt den Eintrag zurück oder null. */
export function validateTrackAnalysis(value: unknown, key?: string): StoredTrackAnalysis | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (!Number.isInteger(v.version) || (v.version as number) < 1) return null;
  if (typeof v.url !== 'string' || !v.url || v.url.length > MAX_URL_CHARS) return null;
  if (key !== undefined && trackAnalysisStoreKey(v.url) !== key) return null;
  if (!fin(v.bpm, 20, 400)) return null;
  if (!fin(v.duration, 0, 24 * 3600)) return null;
  if (typeof v.key !== 'string' || !KEY_RE.test(v.key)) return null;
  if (typeof v.camelot !== 'string' || !CAMELOT_RE.test(v.camelot)) return null;
  if (!fin(v.energy, 0, 1) || !fin(v.danceability, 0, 1) || !fin(v.flux, 0, 10)) return null;
  if (!fin(v.loudness, -200, 20)) return null;
  if (!Array.isArray(v.beats) || v.beats.length > TRACK_ANALYSIS_MAX_BEATS) return null;
  let prev = -1;
  for (const b of v.beats) {
    if (!fin(b, 0, (v.duration as number) + 1) || b <= prev) return null;
    prev = b;
  }
  if (!Array.isArray(v.peaks) || v.peaks.length > TRACK_ANALYSIS_PEAKS) return null;
  for (const p of v.peaks) if (!Number.isInteger(p) || p < 0 || p > 255) return null;
  const allowed = new Set(['version', 'url', 'bpm', 'beats', 'key', 'camelot', 'energy', 'danceability', 'loudness', 'duration', 'flux', 'peaks']);
  for (const k of Object.keys(v)) if (!allowed.has(k)) return null;
  return v as unknown as StoredTrackAnalysis;
}

/** Prüfung des JSON-Texts eines Studio-Speicher-Eintrags (Server). */
export function validateTrackAnalysisEntry(key: string, json: string): boolean {
  if (json.length > TRACK_ANALYSIS_MAX_CHARS) return false;
  try {
    // Der Studio-Speicher verpackt Text noch einmal als JSON; beide Formen sind derselbe Eintrag.
    const outer: unknown = JSON.parse(json);
    return validateTrackAnalysis(typeof outer === 'string' ? JSON.parse(outer) : outer, key) !== null;
  } catch {
    return false;
  }
}

/** Gleichmäßiges Beatgrid aus BPM und erstem Beat, bis `duration`. */
export function buildBeatGrid(bpm: number, firstBeat: number, duration: number): number[] {
  const out: number[] = [];
  if (!(bpm > 0) || !(duration > 0)) return out;
  const period = 60 / bpm;
  for (let k = 0; out.length < TRACK_ANALYSIS_MAX_BEATS; k++) {
    const t = firstBeat + k * period;
    if (t > duration) break;
    out.push(Math.round(t * 1000) / 1000);
  }
  return out;
}
