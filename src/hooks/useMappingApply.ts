import { audioEngine } from '../utils/audioEngine';
import type { TrackType } from '../types';
import { rateFromPitch } from '../core/mixer/deckTempo';
import { DECK_SHORTCUT_EVENT } from '../core/input/shortcuts';

/**
 * Wendet einen gemappten Parameter (target, 0..1) auf die Audio-Engine an.
 *
 * Die Mapping-Engine liefert nur abstrakte Targets (Strings) — erst dieser
 * App-Dispatcher übersetzt sie in konkrete Engine-Aufrufe. Damit bleiben
 * Mappings transportagnostisch und die Audio-Engine UI-frei.
 *
 * Unterstützte Targets:
 * - `mixer.<channel1..8>.<volume|pan>`
 * - `master.volume`
 * - `worklet.<param>` (generische Worklet-Parameter)
 * - `deck.<L|R>.<action>` (Deck-spezifische Aktionen für MIDI-Learn)
 */
export function applyMappedParameter(target: string, value01: number): boolean {
  if (!Number.isFinite(value01)) return false;
  const v = Math.max(0, Math.min(1, value01));

  const mixer = /^mixer\.(channel[1-8])\.(volume|pan)$/.exec(target);
  if (mixer) {
    const track = mixer[1] as TrackType;
    if (mixer[2] === 'volume') audioEngine.setChannelGain(track, v);
    else audioEngine.setChannelPan(track, Math.max(-1, Math.min(1, v * 2 - 1)));
    return true;
  }

  if (target === 'master.volume') {
    audioEngine.setMasterVolume(v);
    return true;
  }

  if (target.startsWith('worklet.')) {
    const param = target.slice('worklet.'.length);
    // MIDI-P2-001: `worklet.` ohne Parameter ist KEIN Erfolg – vorher meldete
    // der Dispatcher hier `true`, ohne irgendetwas zu setzen (stiller
    // Fake-Erfolg; vom Test tests/mappingApply.test.tsx aufgedeckt).
    if (!param) return false;
    audioEngine.setWorkletParam(param, v);
    return true;
  }

  // Deck-Aktionen für MIDI-Learn (G4)
  const deckAction = /^deck\.(L|R)\.(play|cue|hotCue|tempo|loopIn|loopOut|loopToggle|loopHalve|loopDouble|beatJump|keyLock)$/.exec(target);
  if (deckAction) {
    const deckId = deckAction[1] as 'L' | 'R';
    const action = deckAction[2];
    const deck = typeof audioEngine.getDeckPlayer === 'function' ? audioEngine.getDeckPlayer(deckId) : undefined;
    if (!deck) return false;
    
    switch (action) {
      case 'play':
        deck.play();
        return true;
      case 'cue':
        deck.cue();
        return true;
      case 'hotCue': {
        // 0..7 für A-H. MIDI-Tasten senden meist 127 (v = 1): ohne Klemmen
        // ergäbe das Index 8 und der Druck verpuffte.
        const hotCueIndex = Math.min(7, Math.floor(v * 8));
        deck.hotCue(hotCueIndex, 'jump');
        return true;
      }
      case 'tempo': {
        // Fader 0..1 → Pitch -1..+1 im Standardbereich ±8 % (Modell E1,
        // src/core/mixer/deckTempo.ts). Vorher 0.5..2.0: Mittelstellung ergab
        // 1.25 statt 1.0, der Fader konnte die Nullstellung nicht treffen.
        deck.setRate(rateFromPitch(v * 2 - 1));
        return true;
      }
      case 'loopIn':
        deck.setLoopIn();
        return true;
      case 'loopOut':
        deck.setLoopOut();
        return true;
      case 'loopToggle':
        deck.toggleLoop();
        return true;
      case 'loopHalve':
      case 'loopDouble':
        // Über den halter-geprüften Deck-Handler, damit der Loop in der
        // Session landet (nicht nur im Player).
        if (typeof window === 'undefined') return false;
        window.dispatchEvent(new CustomEvent(DECK_SHORTCUT_EVENT, { detail: { kind: action, side: deckId } }));
        return true;
      case 'beatJump': {
        // Sprung −1 / −½ / +½ / +1 Beat je nach Wert
        const jumps = [-1, -0.5, 0.5, 1];
        // Klemmen: v = 1 (Taste 127) ergab jumps[4] = undefined → Position NaN.
        const jumpIndex = Math.min(jumps.length - 1, Math.floor(v * jumps.length));
        const beats = jumps[jumpIndex];
        const bpm = deck.getState().trackBpm || 128;
        deck.beatJump(beats, bpm);
        return true;
      }
      case 'keyLock':
        deck.setKeyLock(v > 0.5);
        return true;
    }
  }

  return false;
}

/** Listet die vom Dispatcher unterstützten Ziel-Pattern (für UI-Hinweise). */
export const SUPPORTED_MAPPING_TARGETS: { pattern: string; description: string }[] = [
  { pattern: 'mixer.channel1.volume', description: 'Kanal-Lautstärke (channel1..channel8)' },
  { pattern: 'mixer.channel1.pan', description: 'Kanal-Pan (channel1..channel8)' },
  { pattern: 'master.volume', description: 'Master-Lautstärke' },
  { pattern: 'worklet.cc_21', description: 'Generischer Worklet-Parameter' },
  { pattern: 'deck.L.play', description: 'Deck L Play' },
  { pattern: 'deck.R.play', description: 'Deck R Play' },
  { pattern: 'deck.L.cue', description: 'Deck L CUE' },
  { pattern: 'deck.R.cue', description: 'Deck R CUE' },
  { pattern: 'deck.L.hotCue', description: 'Deck L Hot Cue (A-H)' },
  { pattern: 'deck.R.hotCue', description: 'Deck R Hot Cue (A-H)' },
  { pattern: 'deck.L.tempo', description: 'Deck L Tempo/Rate' },
  { pattern: 'deck.R.tempo', description: 'Deck R Tempo/Rate' },
  { pattern: 'deck.L.loopIn', description: 'Deck L Loop In' },
  { pattern: 'deck.R.loopIn', description: 'Deck R Loop In' },
  { pattern: 'deck.L.loopOut', description: 'Deck L Loop Out' },
  { pattern: 'deck.R.loopOut', description: 'Deck R Loop Out' },
  { pattern: 'deck.L.loopToggle', description: 'Deck L Loop Toggle/Exit' },
  { pattern: 'deck.R.loopToggle', description: 'Deck R Loop Toggle/Exit' },
  { pattern: 'deck.L.loopHalve', description: 'Deck L Loop halbieren' },
  { pattern: 'deck.R.loopHalve', description: 'Deck R Loop halbieren' },
  { pattern: 'deck.L.loopDouble', description: 'Deck L Loop verdoppeln' },
  { pattern: 'deck.R.loopDouble', description: 'Deck R Loop verdoppeln' },
  { pattern: 'deck.L.beatJump', description: 'Deck L Beat Jump' },
  { pattern: 'deck.R.beatJump', description: 'Deck R Beat Jump' },
  { pattern: 'deck.L.keyLock', description: 'Deck L Key Lock (Master Tempo)' },
  { pattern: 'deck.R.keyLock', description: 'Deck R Key Lock (Master Tempo)' },
];