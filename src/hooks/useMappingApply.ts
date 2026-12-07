import { audioEngine } from '../utils/audioEngine';
import type { TrackType } from '../types';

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
  const deckAction = /^deck\.(L|R)\.(play|cue|hotCue|tempo|loopIn|loopOut|loopToggle|beatJump|keyLock)$/.exec(target);
  if (deckAction) {
    const deckId = deckAction[1] as 'L' | 'R';
    const action = deckAction[2];
    const deck = audioEngine.getDeckPlayer(deckId);
    
    if (!deck) return false;
    
    switch (action) {
      case 'play':
        deck.play();
        return true;
      case 'cue':
        deck.cue();
        return true;
      case 'hotCue': {
        const hotCueIndex = Math.floor(v * 8); // 0..7 für A-H
        deck.hotCue(hotCueIndex, 'jump');
        return true;
      }
      case 'tempo': {
        // Rate from 0.5 to 2.0 based on 0..1
        const rate = 0.5 + v * 1.5;
        deck.setRate(rate);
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
      case 'beatJump': {
        // Jump ± 1/4/8 beats based on value
        const jumps = [-1, -0.5, 0.5, 1];
        const jumpIndex = Math.floor(v * jumps.length);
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
  { pattern: 'deck.L.beatJump', description: 'Deck L Beat Jump' },
  { pattern: 'deck.R.beatJump', description: 'Deck R Beat Jump' },
  { pattern: 'deck.L.keyLock', description: 'Deck L Key Lock (Master Tempo)' },
  { pattern: 'deck.R.keyLock', description: 'Deck R Key Lock (Master Tempo)' },
];