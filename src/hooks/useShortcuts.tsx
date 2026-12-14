/**
 * TODO K3: ein einziger globaler keydown-Listener für die Kürzel aus
 * `src/core/input/shortcuts.ts` plus kleine Übersicht („?“).
 * Kein Speicher auf dem Gerät; Lock-Prüfung über bestehende Wege.
 */
import React, { useEffect, useState } from 'react';
import { audioEngine } from '../utils/audioEngine';
import { webRTCManager } from '../utils/WebRTCManager';
import {
  DECK_SHORTCUT_EVENT, METRONOME_TOGGLE_EVENT, SHORTCUTS,
  isActivatableTarget, isTextInputTarget, resolveShortcut, runShortcut,
} from '../core/input/shortcuts';

export function useShortcuts(): { helpOpen: boolean; closeHelp: () => void } {
  const [helpOpen, setHelpOpen] = useState(false);
  useEffect(() => {
    const isMac = typeof navigator !== 'undefined' && navigator.platform.includes('Mac');
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (isTextInputTarget(e.target)) return;
      const action = resolveShortcut(e, isMac);
      if (!action) return;
      if (action.kind === 'transport' && isActivatableTarget(e.target)) return;
      if (e.repeat && action.kind !== 'closeHelp') { if (action.kind !== 'undo' && action.kind !== 'redo') e.preventDefault(); return; }
      const res = runShortcut(action, {
        isMixerHolder: () => webRTCManager.isMainOutOwner,
        isPlaying: () => audioEngine.getIsPlaying(),
        play: () => { void audioEngine.play(); },
        stop: () => audioEngine.stop(),
        toggleMetronome: () => window.dispatchEvent(new CustomEvent(METRONOME_TOGGLE_EVENT)),
        deckAction: (a) => window.dispatchEvent(new CustomEvent(DECK_SHORTCUT_EVENT, { detail: a })),
        setHelp: (v) => setHelpOpen((p) => (v === 'toggle' ? !p : v)),
      });
      // Nur behandelte Tasten blockieren; Undo/Redo erledigt UndoRedoControls.
      if (res === 'done' || res === 'denied') e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return { helpOpen, closeHelp: () => setHelpOpen(false) };
}

export function ShortcutOverlay({ open, onClose }: { open: boolean; onClose: () => void }): React.ReactElement | null {
  if (!open) return null;
  return (
    <div role="dialog" aria-label="Tastaturkürzel" className="am-shortcuts"
      style={{ position: 'fixed', right: 16, bottom: 16, zIndex: 1000, maxHeight: '70vh', overflow: 'auto',
        background: 'rgba(10,10,14,0.95)', border: '1px solid #444', borderRadius: 8, padding: 12, fontSize: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, marginBottom: 6 }}>
        <b>Tastaturkürzel</b>
        <button type="button" className="am-btn" onClick={onClose} aria-label="Schließen">✕</button>
      </div>
      <table><tbody>
        {SHORTCUTS.map((s) => (
          <tr key={s.combo}><td style={{ paddingRight: 12, whiteSpace: 'nowrap' }}><kbd>{s.keys}</kbd></td><td>{s.label}</td></tr>
        ))}
      </tbody></table>
      <div style={{ opacity: 0.7, marginTop: 6 }}>Transport und Decks nur als mixerMONK-Halter. In Textfeldern inaktiv.</div>
    </div>
  );
}
