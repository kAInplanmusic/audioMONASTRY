/**
 * G1/G2/G4: eine Verteilstelle für Deck-Aktionen aus Tastatur (K3) und MIDI.
 *
 * Tastaturkürzel und MIDI-Ziele lösen dasselbe `DECK_SHORTCUT_EVENT` aus; der
 * CDJ-Skin (DeckControllers.tsx) gibt jede Aktion hierher. Nur der
 * mixerMONK-Halter (`disabled === false`) wirkt, und jede session-relevante
 * Änderung (Loop, Hot Cues, CUE-Punkt, Quantisieren, Tempo, Key Lock, Slip) und Play geht über dieselben
 * Handler wie die Bildschirmtasten in die Mixer-Session – nicht nur in den
 * DeckPlayer, dessen Session-Abgleich sie sonst überschriebe.
 */
import type { ShortcutAction, DeckSide } from '../input/shortcuts';

export type DeckAction = Extract<ShortcutAction, { side: DeckSide }>;

export interface DeckActionHandlers {
  hotCue: (index: number) => void;
  loopIn: () => void;
  loopOut: () => void;
  reloop: () => void;
  loopHalve: () => void;
  loopDouble: () => void;
  cue: (event: 'down' | 'up') => void;
  beatJump: (beats: number) => void;
  toggleQuantize: () => void;
  /** Tempo-Fader, Pitch −1..+1 (Modell E1). */
  tempo: (pitch: number) => void;
  playPause: () => void;
  keyLock: (on: boolean) => void;
  /** G3: Slip-Mode des Decks (Session-Feld `slip`). */
  slip: (on: boolean) => void;
}

/** Führt `a` für dieses Deck aus; `false` = nicht zuständig oder gesperrt. */
export function runDeckAction(a: ShortcutAction, side: DeckSide, disabled: boolean, h: DeckActionHandlers): boolean {
  if (disabled || !('side' in a) || a.side !== side) return false;
  switch (a.kind) {
    case 'hotCue': h.hotCue(a.index); return true;
    case 'loopIn': h.loopIn(); return true;
    case 'loopOut': h.loopOut(); return true;
    case 'reloop': h.reloop(); return true;
    case 'loopHalve': h.loopHalve(); return true;
    case 'loopDouble': h.loopDouble(); return true;
    case 'cue': h.cue(a.event); return true;
    case 'beatJump':
      if (!Number.isFinite(a.beats) || a.beats === 0) return false;
      h.beatJump(a.beats);
      return true;
    case 'quantize': h.toggleQuantize(); return true;
    case 'tempo':
      if (!Number.isFinite(a.pitch)) return false;
      h.tempo(Math.max(-1, Math.min(1, a.pitch)));
      return true;
    case 'play': h.playPause(); return true;
    case 'keyLock': h.keyLock(a.on); return true;
    case 'slip': h.slip(a.on); return true;
    default: return false;
  }
}
