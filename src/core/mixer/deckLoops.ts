/**
 * Reine Logik der Loop-, Beat-Jump- und Quantisier-Tasten im CDJ-Skin.
 * Kein Audio, kein Speicher: die Oberfläche überträgt das Ergebnis an den
 * DeckPlayer (`restoreLoop`, `beatJump`) und schreibt den Loop als `s.loop`
 * in die Mixer-Session (nur der Mixer-Halter schreibt).
 */

/** Loop eines Decks, wie er in der Mixer-Session liegt (Sekunden im Titel). */
export interface SessionLoop {
  start: number;
  /** 0 = nur Loop In gesetzt. */
  end: number;
  on: boolean;
}

/** Beatgrid in Sekunden: Tempo und erster Schlag. */
export interface BeatClock {
  bpm: number;
  firstBeatSec: number;
}

export const AUTO_LOOP_BEATS = [1, 2, 4, 8, 16] as const;
export const BEAT_JUMP_BEATS = [1, 4, 16] as const;

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** Gespeicherten Loop prüfen; alles Ungültige wird `null`. */
export function sanitizeLoop(v: unknown): SessionLoop | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (!fin(o.start) || !fin(o.end) || typeof o.on !== 'boolean' || o.start < 0 || o.end < 0) return null;
  if (o.end !== 0 && o.end <= o.start) return null;
  return { start: o.start, end: o.end, on: o.on && o.end > o.start };
}

/** Loop In: setzt den Anfang; ein bestehendes Ende bleibt nur, wenn es dahinter liegt. */
export function loopIn(loop: SessionLoop | null, position: number): SessionLoop | null {
  if (!fin(position) || position < 0) return loop;
  const end = loop && loop.end > position ? loop.end : 0;
  return { start: position, end, on: false };
}

/** Loop Out: setzt das Ende hinter dem Anfang und schaltet den Loop ein. */
export function loopOut(loop: SessionLoop | null, position: number): SessionLoop | null {
  if (!loop || !fin(position) || position <= loop.start) return loop;
  return { start: loop.start, end: position, on: true };
}

export interface ReloopResult {
  loop: SessionLoop | null;
  /** Ziel beim Wiedereinschalten (Loop-Anfang), sonst null. */
  seekTo: number | null;
}

/** Reloop/Exit: läuft der Loop → verlassen; sonst einschalten und zum Anfang springen. */
export function reloopExit(loop: SessionLoop | null): ReloopResult {
  if (!loop || !(loop.end > loop.start)) return { loop, seekTo: null };
  if (loop.on) return { loop: { ...loop, on: false }, seekTo: null };
  return { loop: { ...loop, on: true }, seekTo: loop.start };
}

/** Hot Cue: liegt das Ziel außerhalb des laufenden Loops, endet der Loop (wie am CDJ); er bleibt für Reloop erhalten. */
export function loopAfterJump(loop: SessionLoop | null, position: number): SessionLoop | null {
  return loop?.on && (position < loop.start || position >= loop.end) ? { ...loop, on: false } : loop;
}

/** Länge eines Beats in Sekunden oder null. */
function beatSeconds(bpm: number | undefined): number | null {
  return bpm && fin(bpm) && bpm > 0 ? 60 / bpm : null;
}

/** Letzter Beat an oder vor `position` (ohne Grid: Beat 0 bei Sekunde 0). */
export function beatAtOrBefore(position: number, clock: BeatClock): number | null {
  const beat = beatSeconds(clock.bpm);
  if (!beat || !fin(position)) return null;
  const first = fin(clock.firstBeatSec) ? clock.firstBeatSec : 0;
  const n = Math.floor((position - first) / beat + 1e-9);
  return Math.max(0, first + n * beat);
}

/** Nächster Beat zur Position (Quantisieren der Hot Cues). */
export function quantizeToBeat(position: number, clock: BeatClock): number {
  const beat = beatSeconds(clock.bpm);
  if (!beat || !fin(position)) return position;
  const first = fin(clock.firstBeatSec) ? clock.firstBeatSec : 0;
  const q = first + Math.round((position - first) / beat) * beat;
  return q < 0 ? q + beat : q;
}

/** Auto-Loop über n Beats ab dem letzten Beat an oder vor der Position. */
export function autoLoop(position: number, beats: number, clock: BeatClock, duration: number): SessionLoop | null {
  const beat = beatSeconds(clock.bpm);
  const start = beatAtOrBefore(position, clock);
  if (!beat || start === null || !(beats > 0)) return null;
  const end = start + beats * beat;
  if (!(duration > 0) || end > duration + 1e-9) return null;
  return { start, end, on: true };
}

/** Gleichheit zweier Loops (für Session-Abgleich ohne Schreibschleife). */
export function sameLoop(a: SessionLoop | null, b: SessionLoop | null): boolean {
  if (!a || !b) return a === b;
  return a.on === b.on && Math.abs(a.start - b.start) < 1e-4 && Math.abs(a.end - b.end) < 1e-4;
}

/** Kleinste Loop-Länge beim Halbieren: 1/32 Beat. */
const MIN_LOOP_BEATS = 1 / 32;
/** Ohne Tempo: kleinste Loop-Länge in Sekunden. */
const MIN_LOOP_SEC_NO_BPM = 0.001;

const hasRange = (loop: SessionLoop | null): loop is SessionLoop => !!loop && loop.end > loop.start;

/** Loop halbieren: Anfang bleibt, Länge nie unter 1/32 Beat. */
export function loopHalve(loop: SessionLoop | null, bpm?: number): SessionLoop | null {
  if (!hasRange(loop)) return loop;
  const beat = beatSeconds(bpm);
  const min = beat ? beat * MIN_LOOP_BEATS : MIN_LOOP_SEC_NO_BPM;
  const len = loop.end - loop.start;
  const next = Math.max(min, len / 2);
  if (next >= len - 1e-9) return loop;
  return { ...loop, end: loop.start + next };
}

/** Loop verdoppeln: Anfang bleibt, Ende höchstens am Titelende. */
export function loopDouble(loop: SessionLoop | null, duration: number): SessionLoop | null {
  if (!hasRange(loop) || !fin(duration) || duration <= loop.start) return loop;
  const end = Math.min(duration, loop.start + 2 * (loop.end - loop.start));
  if (end <= loop.end + 1e-9) return loop;
  return { ...loop, end };
}

/** Gespeicherter Loop der Deck-Liste. */
export interface SavedLoop {
  start: number;
  end: number;
}

export const MAX_SAVED_LOOPS = 8;

/** Gespeicherte Liste prüfen: nur gültige Bereiche, höchstens 8. */
export function sanitizeSavedLoops(v: unknown): SavedLoop[] {
  if (!Array.isArray(v)) return [];
  const out: SavedLoop[] = [];
  for (const it of v) {
    if (out.length >= MAX_SAVED_LOOPS) break;
    const o = it as Record<string, unknown> | null;
    if (o && fin(o.start) && fin(o.end) && o.start >= 0 && o.end > o.start) out.push({ start: o.start, end: o.end });
  }
  return out;
}

/** Aktuellen Loop speichern; Doppelte und volle Liste ändern nichts. */
export function saveLoop(list: SavedLoop[], loop: SessionLoop | null): SavedLoop[] {
  if (!hasRange(loop) || list.length >= MAX_SAVED_LOOPS) return list;
  if (list.some((l) => sameLoop({ ...l, on: true }, { start: loop.start, end: loop.end, on: true }))) return list;
  return [...list, { start: loop.start, end: loop.end }];
}

/** Eintrag löschen. */
export function deleteSavedLoop(list: SavedLoop[], index: number): SavedLoop[] {
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return list;
  return list.filter((_, i) => i !== index);
}

/** Eintrag als aktiven, eingeschalteten Loop abrufen. */
export function recallSavedLoop(list: SavedLoop[], index: number): SessionLoop | null {
  const l = list[index];
  return l ? { start: l.start, end: l.end, on: true } : null;
}
