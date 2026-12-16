/**
 * Reine Entscheidungslogik der CDJ-Tasten (SYNC, CUE, Hot Cues).
 * Kein Audio, kein Speicher: die Oberfläche führt die gelieferten Schritte
 * am DeckPlayer aus und schreibt Hot Cues/Cue-Punkt in die Mixer-Session.
 */
import type { BeatGridInfo } from '../../audio/beat/beatGridModel';
import { calculateSync, phaseSyncPosition, type PitchRange, DEFAULT_PITCH_RANGE } from './deckTempo';

export interface SyncPlanInput {
  /** BPM des geladenen Titels (Beatgrid bevorzugt, sonst Katalog). */
  trackBpm: number | undefined;
  masterBpm: number;
  range?: PitchRange;
  grid: BeatGridInfo | null;
  deckPosition: number;
  deckPlaying: boolean;
  masterSeconds: number;
  masterPlaying: boolean;
  /** TODO 2.6 I3: Projekt-Taktart; fehlt → Takt aus dem Beatgrid (bisher). */
  timeSignature?: unknown;
}

export interface SyncPlan {
  rate: number;
  pitch: number;
  /** Zielposition für Phasengleichheit oder null (kein Sprung). */
  seekTo: number | null;
}

/**
 * TODO 2.6 I4-Rest: SYNC-Eingaben an die Tempo-Map anpassen. Mit `mapped`
 * gelten Tempo und Taktart an der Transportposition, die Master-Zeit zählt ab
 * der Eins des gültigen Segments (Phase im Takt bleibt exakt). Ohne Map wird
 * die Eingabe unverändert zurückgegeben.
 */
export function syncInputFromTempo(
  input: SyncPlanInput,
  tempo: { bpm: number; timeSig: unknown; segmentSeconds: number; mapped: boolean } | null | undefined,
): SyncPlanInput {
  if (!tempo?.mapped) return input;
  return { ...input, masterBpm: tempo.bpm, timeSignature: tempo.timeSig, masterSeconds: tempo.segmentSeconds };
}

/** SYNC: Rate auf Master-BPM; Phase auf den nächsten Takt, wenn Beatgrid und beide laufen. */
export function planSync(p: SyncPlanInput): SyncPlan | null {
  const trackBpm = p.grid && p.grid.bpm > 0 ? p.grid.bpm : p.trackBpm;
  if (!trackBpm || !(trackBpm > 0) || !(p.masterBpm > 0)) return null;
  const sync = calculateSync(trackBpm, p.masterBpm, p.range ?? DEFAULT_PITCH_RANGE);
  let seekTo: number | null = null;
  if (p.grid && p.grid.sampleRate > 0 && p.deckPlaying && p.masterPlaying) {
    const target = phaseSyncPosition({
      deckPosition: p.deckPosition,
      trackBpm,
      firstBeatSec: p.grid.firstBeatOffsetSamples / p.grid.sampleRate,
      beatsPerBar: p.grid.beatsPerBar,
      masterSeconds: p.masterSeconds,
      masterBpm: p.masterBpm,
      timeSignature: p.timeSignature,
    });
    if (target !== null && Math.abs(target - p.deckPosition) > 1e-3) seekTo = target;
  }
  return { rate: sync.rate, pitch: sync.pitch, seekTo };
}

export type CueOp = 'setCue' | 'play' | 'stopToCue';

export interface CueResult {
  ops: CueOp[];
  /** true, solange CUE gedrückt im Vorhörmodus spielt. */
  previewing: boolean;
}

/**
 * CDJ-CUE: Pause + Drücken setzt den Cue-Punkt und spielt, solange gehalten;
 * Loslassen springt zurück und pausiert. Spielt das Deck, springt Drücken zum
 * Cue-Punkt und pausiert.
 */
export function cueButton(event: 'down' | 'up', s: { playing: boolean; previewing: boolean }): CueResult {
  if (event === 'down') {
    if (s.playing && !s.previewing) return { ops: ['stopToCue'], previewing: false };
    if (s.previewing) return { ops: [], previewing: true };
    return { ops: ['setCue', 'play'], previewing: true };
  }
  if (s.previewing) return { ops: ['stopToCue'], previewing: false };
  return { ops: [], previewing: false };
}

export type HotCueAction =
  | { kind: 'set'; cues: number[] }
  | { kind: 'jump'; position: number }
  | { kind: 'none' };

/** Hot Cue A–H: leer → Position im Titel speichern; belegt → dorthin springen. */
export function hotCueClick(cues: readonly number[], index: number, deck: { loaded: boolean; position: number }): HotCueAction {
  if (index < 0 || index >= cues.length || !deck.loaded) return { kind: 'none' };
  const at = cues[index];
  if (at >= 0) return { kind: 'jump', position: at };
  if (!Number.isFinite(deck.position) || deck.position < 0) return { kind: 'none' };
  return { kind: 'set', cues: cues.map((c, k) => (k === index ? deck.position : c)) };
}

/** Hot Cue löschen (Doppelklick). */
export function hotCueClear(cues: readonly number[], index: number): number[] {
  return cues.map((c, k) => (k === index ? -1 : c));
}

/* ------------------------------------------------------------------ */
/* E3: Master-Deck (wie „MASTER“ am CDJ)                               */
/* ------------------------------------------------------------------ */

export type DeckId = 'L' | 'R';

/** Gespeicherten Wert prüfen: nur 'L', 'R' oder null. */
export function sanitizeMasterDeck(v: unknown): DeckId | null {
  return v === 'L' || v === 'R' ? v : null;
}

/** MASTER-Taste: dieses Deck wird Tempo-Master; erneutes Drücken am Master hebt es auf. */
export function pressMaster(current: DeckId | null, side: DeckId): DeckId | null {
  return current === side ? null : side;
}

/**
 * Automatische Übergabe wie bei Pioneer: stoppt das Master-Deck und läuft das
 * andere, wird das andere Master. Sonst bleibt es, wie es ist.
 */
export function masterAfterStop(current: DeckId | null, playing: Record<DeckId, boolean>): DeckId | null {
  if (!current || playing[current]) return current;
  const other: DeckId = current === 'L' ? 'R' : 'L';
  return playing[other] ? other : current;
}

/** Uhr eines laufenden Decks für SYNC: effektive BPM und Zeit ab seinem ersten Beat. */
export interface DeckClockInput {
  trackBpm: number | undefined;
  rate: number;
  position: number;
  firstBeatSec: number;
  playing: boolean;
}

/**
 * SYNC-Ziel: ist das andere Deck Master (und hat Tempo), folgt das Deck dessen
 * effektiver BPM; die Master-Zeit läuft ab dessen erstem Beat (Takt 1),
 * umgerechnet auf die effektive BPM. Sonst `null` → Transport wie bisher.
 */
export function masterDeckSyncInput(
  side: DeckId,
  master: DeckId | null,
  masterDeck: DeckClockInput | null,
): { masterBpm: number; masterSeconds: number; masterPlaying: boolean } | null {
  if (!master || master === side || !masterDeck) return null;
  const { trackBpm, rate } = masterDeck;
  if (!trackBpm || !(trackBpm > 0) || !(rate > 0)) return null;
  const masterBpm = trackBpm * rate;
  const masterSeconds = Math.max(0, masterDeck.position - masterDeck.firstBeatSec) / rate;
  return { masterBpm, masterSeconds, masterPlaying: masterDeck.playing };
}
