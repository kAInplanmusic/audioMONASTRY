/**
 * F3: Tonart-Anzeige je Deck (reine Funktionen, keine Analyse, kein Speicher).
 *
 * Quelle der Tonart ist das vorhandene Analyseergebnis (`TrackAnalysis.camelot`
 * aus `utils/audioAnalyzer.ts`). Ohne wirksamen Key Lock verschiebt die Rate die
 * Tonhöhe um 12·log2(rate) Halbtöne; die Anzeige rundet auf ganze Halbtöne.
 *
 * Seit F2 dehnt die V2-Sample-Stimme des Decks mit Key Lock per WSOLA
 * (`core/audio/live/keyLockStretcher.ts`); die Rate ändert dann nur das Tempo.
 * Derselbe V2-Kanal speist Monitor und Backend-Main, daher gilt das auf beiden.
 */
import { pitchShiftSemitones } from '../audio/worklets/timeStretchWorklet';

export const KEY_LOCK_STRETCH_AVAILABLE = true;

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
// Camelot pro Grundton (Index 0 = C), identisch zu audioAnalyzer.ts (Cm = 5A, Am = 8A).
const CAMELOT_MAJOR = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const CAMELOT_MINOR = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];

export interface CamelotKey {
  num: number; // 1..12
  minor: boolean; // A = Moll, B = Dur
}

export function parseCamelot(value: string | null | undefined): CamelotKey | null {
  const m = /^\s*(\d{1,2})\s*([AaBb])\s*$/.exec(value ?? '');
  if (!m) return null;
  const num = Number(m[1]);
  if (num < 1 || num > 12) return null;
  return { num, minor: m[2].toUpperCase() === 'A' };
}

export const formatCamelot = (k: CamelotKey): string => `${k.num}${k.minor ? 'A' : 'B'}`;

const FLAT_TO_SHARP: Record<string, string> = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };

/**
 * Camelot aus einem Analyseergebnis. Der Tonartname hat Vorrang: ältere
 * gespeicherte Analysen tragen noch die früher verschobene Moll-Tabelle
 * (z. B. Cm → 8A); der Name selbst war immer richtig.
 */
export function camelotFromAnalysis(a: { key?: string | null; camelot?: string | null } | null | undefined): string | null {
  const m = /^\s*([A-Ga-g])([#b]?)\s*(m|min|minor)?\s*$/.exec(a?.key ?? '');
  if (m) {
    let root = m[1].toUpperCase() + (m[2] ?? '');
    root = FLAT_TO_SHARP[root] ?? root;
    const idx = NOTE_NAMES.indexOf(root);
    if (idx >= 0) return (m[3] ? CAMELOT_MINOR : CAMELOT_MAJOR)[idx];
  }
  return parseCamelot(a?.camelot) ? (a?.camelot ?? null) : null;
}

/** Grundton-Index (0 = C) eines Camelot-Werts. */
function rootIndex(k: CamelotKey): number {
  return (k.minor ? CAMELOT_MINOR : CAMELOT_MAJOR).indexOf(formatCamelot(k));
}

/** Musikalischer Name, z. B. 8A → "Am", 8B → "C". */
export function camelotToKeyName(k: CamelotKey): string {
  return NOTE_NAMES[rootIndex(k)] + (k.minor ? 'm' : '');
}

/** Camelot-Wert um ganze Halbtöne transponieren. */
export function transposeCamelot(k: CamelotKey, semitones: number): CamelotKey {
  const shift = ((Math.round(semitones) % 12) + 12) % 12;
  const idx = (rootIndex(k) + shift) % 12;
  const parsed = parseCamelot((k.minor ? CAMELOT_MINOR : CAMELOT_MAJOR)[idx]);
  return parsed ?? k;
}

/** Ganzzahlige Halbtonverschiebung eines Decks (0 bei wirksamem Key Lock). */
export function deckSemitoneShift(rate: number, keyLock: boolean): number {
  if (keyLock && KEY_LOCK_STRETCH_AVAILABLE) return 0;
  return Math.round(pitchShiftSemitones(rate));
}

export interface DeckKeyView {
  camelot: string;
  name: string;
  shift: number;
}

/** Wirksame Tonart eines Decks oder null, wenn keine Analyse vorliegt. */
export function effectiveDeckKey(camelot: string | null | undefined, rate: number, keyLock: boolean): DeckKeyView | null {
  const base = parseCamelot(camelot);
  if (!base) return null;
  const shift = deckSemitoneShift(rate, keyLock);
  const k = transposeCamelot(base, shift);
  return { camelot: formatCamelot(k), name: camelotToKeyName(k), shift };
}

export type KeyCompat = 'same' | 'adjacent' | 'relative' | 'clash';

/** Harmonische Verträglichkeit nach Camelot: gleich, ±1 (gleicher Buchstabe), parallel A↔B. */
export function keyCompatibility(a: string | null | undefined, b: string | null | undefined): KeyCompat | null {
  const ka = parseCamelot(a);
  const kb = parseCamelot(b);
  if (!ka || !kb) return null;
  if (ka.num === kb.num && ka.minor === kb.minor) return 'same';
  if (ka.num === kb.num) return 'relative';
  const d = Math.abs(ka.num - kb.num);
  if (ka.minor === kb.minor && (d === 1 || d === 11)) return 'adjacent';
  return 'clash';
}

export const KEY_COMPAT_LABEL: Record<KeyCompat, string> = {
  same: 'gleiche Tonart',
  adjacent: '±1 Camelot',
  relative: 'Paralleltonart',
  clash: 'nicht harmonisch',
};

/** Anzeigetext eines Decks: "Am · 8A (+1)" oder "–". */
export function formatDeckKey(v: DeckKeyView | null): string {
  if (!v) return '–';
  return `${v.name} · ${v.camelot}${v.shift ? ` (${v.shift > 0 ? '+' : ''}${v.shift})` : ''}`;
}
