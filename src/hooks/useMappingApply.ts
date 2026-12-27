import { useEffect } from 'react';
import { audioEngine } from '../utils/audioEngine';
import { webMIDIAdapter } from '../core/adapters';
import { controlHub } from '../core/hardware/ControlHub';
import { mappingStore } from '../core/mapping/MappingStore';
import { webMidiGranted } from '../utils/midiAccess';
import { webRTCManager } from '../utils/WebRTCManager';
import { isPluginSettingsHolder } from '../utils/pluginSettings';
import { DECK_NOTICE_EVENT, DECK_SHORTCUT_EVENT, DENIED_NOTICE, DESK_CHANNEL_EVENT, type DeskChannelControl, type ShortcutAction } from '../core/input/shortcuts';
import { requestDeskMasterLevel } from '../core/session/masterLevelSession';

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
    // „Kanal n" am Controller = Pultkanal n, egal welcher Eingang dort liegt. Der
    // Pult-Stand ist die Quelle: nur so folgen Main/PA, Anzeige und die anderen Nutzer.
    const detail: DeskChannelControl = { index: Number(mixer[1].slice(7)) - 1, patch: mixer[2] === 'volume' ? { fader: v } : { pan: v * 2 - 1 } };
    window.dispatchEvent(new CustomEvent(DESK_CHANNEL_EVENT, { detail }));
    return true;
  }

  // TODO 3.5: Pult-Master-Fader in den Session-Stand (nur Mixer-Halter); Main/PA und
  // Monitor folgen über `mainOutputGain`, keine lokale Wirkung.
  if (target === 'master.volume') return requestDeskMasterLevel(v);

  if (target.startsWith('worklet.')) {
    const param = target.slice('worklet.'.length);
    // MIDI-P2-001: `worklet.` ohne Parameter ist KEIN Erfolg – vorher meldete
    // der Dispatcher hier `true`, ohne irgendetwas zu setzen (stiller
    // Fake-Erfolg; vom Test tests/mappingApply.test.tsx aufgedeckt).
    if (!param) return false;
    audioEngine.setWorkletParam(param, v);
    return true;
  }

  // Deck-Aktionen für MIDI-Learn (G4). Alles, was die Mixer-Session betrifft
  // (Loop, Hot Cues, CUE, Beat Jump, Quantisieren, Tempo), läuft über das
  // Deck-Ereignis zu den halter-geprüften Handlern im CDJ-Skin
  // (core/mixer/deckActions.ts) – direkt am DeckPlayer gesetzte Werte
  // überschrieb sonst der Session-Abgleich, und Nicht-Halter wirkten mit.
  const deckAction = /^deck\.(L|R)\.(play|cue|hotCue[A-H]?|tempo|loopIn|loopOut|loopToggle|loopHalve|loopDouble|beatJump|beatJump(?:Back|Fwd)(?:1|4|16)|quantize|keyLock|slip|master|jogTouch|jog)$/.exec(target);
  if (deckAction) {
    const side = deckAction[1] as 'L' | 'R';
    const action = deckAction[2];
    const toDeck = (a: ShortcutAction): boolean => {
      if (typeof window === 'undefined') return false;
      window.dispatchEvent(new CustomEvent(DECK_SHORTCUT_EVENT, { detail: a }));
      return true;
    };
    // Ein Pad je Hot Cue; die Anschlagstärke spielt keine Rolle.
    const pad = /^hotCue([A-H])$/.exec(action);
    if (pad) return toDeck({ kind: 'hotCue', side, index: pad[1].charCodeAt(0) - 65, event: v > 0 ? 'down' : 'up' });
    // Tasten wirken beim Drücken (auch leise Pads), nie noch einmal beim Loslassen:
    // sonst schaltet EXIT den Loop wieder ein und ein Beat Jump springt doppelt.
    if (v <= 0 && /^(play|loop|quantize|master)|^beatJump(Back|Fwd)/.test(action)) return true;

    switch (action) {
      // Taste: 127 = drücken, 0 = loslassen (CUE-Vorhören wie am CDJ).
      case 'cue': return toDeck({ kind: 'cue', side, event: v > 0 ? 'down' : 'up' });
      // 0..7 für A-H; v = 1 (Taste 127) wird auf H geklemmt. Leerer Platz
      // setzt, belegter springt – wie die Bildschirmtaste.
      // G3: Wert 0 (Note-Off) = Loslassen – mit Slip zurück zum Schatten;
      // vorher setzte/sprang Note-Off fälschlich auf Hot Cue A.
      case 'hotCue': return v > 0
        ? toDeck({ kind: 'hotCue', side, index: Math.min(7, Math.floor(v * 8)), event: 'down' })
        : toDeck({ kind: 'hotCue', side, index: 0, event: 'up' });
      // Fader 0..1 → Pitch −1..+1 (±8 %, Modell E1) in die Session.
      case 'tempo': return toDeck({ kind: 'tempo', side, pitch: v * 2 - 1 });
      case 'loopIn': return toDeck({ kind: 'loopIn', side });
      case 'loopOut': return toDeck({ kind: 'loopOut', side });
      case 'loopToggle': return toDeck({ kind: 'reloop', side });
      case 'loopHalve': return toDeck({ kind: 'loopHalve', side });
      case 'loopDouble': return toDeck({ kind: 'loopDouble', side });
      case 'beatJump': {
        // Ein Regler: −1 / −½ / +½ / +1 Beat je nach Wert (v = 1 geklemmt).
        const jumps = [-1, -0.5, 0.5, 1];
        return toDeck({ kind: 'beatJump', side, beats: jumps[Math.min(jumps.length - 1, Math.floor(v * jumps.length))] });
      }
      case 'quantize': return toDeck({ kind: 'quantize', side });
      // Key Lock folgt dem Wert (Session-Feld).
      case 'play': return toDeck({ kind: 'play', side });
      case 'keyLock': return toDeck({ kind: 'keyLock', side, on: v > 0.5 });
      case 'slip': return toDeck({ kind: 'slip', side, on: v > 0.5 });
      case 'master': return toDeck({ kind: 'master', side });
      // E4/G3: Teller-Berührung (Note an/aus) und Jog-Bewegung (0..1, Mitte 0,5).
      case 'jogTouch': return toDeck({ kind: 'jogTouch', side, on: v > 0 });
      case 'jog': return toDeck({ kind: 'jog', side, value: v });
    }
    const jump = /^beatJump(Back|Fwd)(1|4|16)$/.exec(action);
    return jump ? toDeck({ kind: 'beatJump', side, beats: (jump[1] === 'Back' ? -1 : 1) * Number(jump[2]) }) : false;
  }

  return false;
}

/**
 * Verbindet den MIDI-Eingang mit den gelernten Zuordnungen (idempotent). Fragt den
 * Browser um Zugriff; ohne vorhandene Erlaubnis nur nach einer Nutzeraktion aufrufen.
 */
export async function connectMidiMappings(): Promise<void> {
  if (!controlHub.listStatus().some((s) => s.adapterId === webMIDIAdapter.id && s.connected)) await controlHub.connect(webMIDIAdapter.id);
}

/**
 * Gelernte Zuordnungen wirken im ganzen Studio, nicht nur bei offenem
 * Controller-Dashboard. Jede Nachricht geht direkt an ihr Ziel; über React-State
 * gingen dicht aufeinanderfolgende (Drücken/Loslassen, Jog) verloren.
 */
export function useControlMappings(): void {
  useEffect(() => {
    controlHub.register(webMIDIAdapter);
    const off = controlHub.onControlEvent((ev) => {
      for (const m of mappingStore.engineRef.map(ev)) {
        // Kanalregler gehören dem mixerMONK-Halter, Worklet-Parameter dem von dspMONK;
        // Deck- und Master-Ziele prüfen das in ihrem Weg selbst.
        const denied = m.target.startsWith('mixer.') ? !webRTCManager.isMainOutOwner : m.target.startsWith('worklet.') && !isPluginSettingsHolder('dsp');
        if (denied) window.dispatchEvent(new CustomEvent(DECK_NOTICE_EVENT, { detail: DENIED_NOTICE }));
        else applyMappedParameter(m.target, m.value01);
      }
    });
    void mappingStore.load();
    // Ohne erteilte Erlaubnis keine Nachfrage beim Start: MIDI AN oder das Dashboard verbinden dann.
    void webMidiGranted().then((granted) => { if (granted) void connectMidiMappings(); });
    return off;
  }, []);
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
  { pattern: 'deck.L.hotCue', description: 'Deck L Hot Cue (A-H je nach Wert)' },
  { pattern: 'deck.R.hotCue', description: 'Deck R Hot Cue (A-H je nach Wert)' },
  ...(['L', 'R'] as const).flatMap((side) => [...'ABCDEFGH'].map((l) => ({ pattern: `deck.${side}.hotCue${l}`, description: `Deck ${side} Hot Cue ${l}` }))),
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
  { pattern: 'deck.L.beatJumpBack1', description: 'Deck L Beat Jump −1' },
  { pattern: 'deck.L.beatJumpBack4', description: 'Deck L Beat Jump −4' },
  { pattern: 'deck.L.beatJumpBack16', description: 'Deck L Beat Jump −16' },
  { pattern: 'deck.L.beatJumpFwd1', description: 'Deck L Beat Jump +1' },
  { pattern: 'deck.L.beatJumpFwd4', description: 'Deck L Beat Jump +4' },
  { pattern: 'deck.L.beatJumpFwd16', description: 'Deck L Beat Jump +16' },
  { pattern: 'deck.R.beatJumpBack1', description: 'Deck R Beat Jump −1' },
  { pattern: 'deck.R.beatJumpBack4', description: 'Deck R Beat Jump −4' },
  { pattern: 'deck.R.beatJumpBack16', description: 'Deck R Beat Jump −16' },
  { pattern: 'deck.R.beatJumpFwd1', description: 'Deck R Beat Jump +1' },
  { pattern: 'deck.R.beatJumpFwd4', description: 'Deck R Beat Jump +4' },
  { pattern: 'deck.R.beatJumpFwd16', description: 'Deck R Beat Jump +16' },
  { pattern: 'deck.L.quantize', description: 'Deck L Quantisieren an/aus' },
  { pattern: 'deck.R.quantize', description: 'Deck R Quantisieren an/aus' },
  { pattern: 'deck.L.keyLock', description: 'Deck L Key Lock (Master Tempo)' },
  { pattern: 'deck.R.keyLock', description: 'Deck R Key Lock (Master Tempo)' },
  { pattern: 'deck.L.slip', description: 'Deck L Slip-Mode' },
  { pattern: 'deck.R.slip', description: 'Deck R Slip-Mode' },
  { pattern: 'deck.L.master', description: 'Deck L MASTER (Tempo-Master)' },
  { pattern: 'deck.R.master', description: 'Deck R MASTER (Tempo-Master)' },
  { pattern: 'deck.L.jogTouch', description: 'Deck L Jog berührt (Scratch im Scratch-Modus)' },
  { pattern: 'deck.R.jogTouch', description: 'Deck R Jog berührt (Scratch im Scratch-Modus)' },
  { pattern: 'deck.L.jog', description: 'Deck L Jog-Bewegung (Scratch/Nudge)' },
  { pattern: 'deck.R.jog', description: 'Deck R Jog-Bewegung (Scratch/Nudge)' },
];