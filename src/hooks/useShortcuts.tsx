/**
 * TODO K3: ein einziger globaler keydown-Listener für die Kürzel aus
 * `src/core/input/shortcuts.ts` plus kleine Übersicht („?“).
 * Kein Speicher auf dem Gerät; Lock-Prüfung über bestehende Wege.
 */
import React, { useEffect, useState } from 'react';
import { audioEngine } from '../utils/audioEngine';
import { webRTCManager } from '../utils/WebRTCManager';
import { flushPluginSettings, isPluginSettingsHolder } from '../utils/pluginSettings';
import { CANONICAL_PLUGIN_IDS } from '../plugins/adapters';
import { getUndoSummary } from './useUndoRedo';
import {
  DECK_NOTICE_EVENT, DECK_SHORTCUT_EVENT, DENIED_NOTICE, METRONOME_TOGGLE_EVENT, SHORTCUTS,
  isActivatableTarget, isApplePlatform, isTextInputTarget, rackPluginIdOf, resolveShortcut, runPluginUndo, runShortcut,
} from '../core/input/shortcuts';

export function useShortcuts(): { helpOpen: boolean; closeHelp: () => void; notice: string | null } {
  const [helpOpen, setHelpOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // K3: verweigerte Aktionen (Tastatur, MIDI) kurz sichtbar melden.
  useEffect(() => {
    let t = 0;
    const on = (e: Event) => {
      const msg = (e as CustomEvent<string>).detail;
      setNotice(typeof msg === 'string' && msg ? msg : DENIED_NOTICE);
      window.clearTimeout(t);
      t = window.setTimeout(() => setNotice(null), Math.max(2500, (typeof msg === 'string' ? msg.length : 0) * 75));
    };
    window.addEventListener(DECK_NOTICE_EVENT, on);
    return () => { window.removeEventListener(DECK_NOTICE_EVENT, on); window.clearTimeout(t); };
  }, []);
  useEffect(() => {
    // G3: gedrückte Hot-Cue-Tasten (Code → Seite), damit Loslassen auch nach
    // vorzeitigem Lösen der Umschalttaste das richtige Deck trifft.
    const heldCues = new Map<string, 'L' | 'R'>();
    const isMac = typeof navigator !== 'undefined' && isApplePlatform(navigator.platform);
    // K3: zuletzt selbst bediente Rack-Zeile (nur Arbeitsspeicher).
    let lastUsed: string | null = null;
    const onUse = (e: Event) => { const id = rackPluginIdOf(e.target); if (id) lastUsed = id; };
    const notify = (msg: string) => window.dispatchEvent(new CustomEvent(DECK_NOTICE_EVENT, { detail: msg }));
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
        deckAction: (a) => {
          if (a.kind === 'hotCue') heldCues.set(e.code, a.side);
          window.dispatchEvent(new CustomEvent(DECK_SHORTCUT_EVENT, { detail: a.kind === 'hotCue' ? { ...a, event: 'down' } : a }));
        },
        setHelp: (v) => setHelpOpen((p) => (v === 'toggle' ? !p : v)),
        undoRedo: (kind) => runPluginUndo(kind, {
          lastUsed: () => lastUsed,
          plugins: CANONICAL_PLUGIN_IDS,
          isController: isPluginSettingsHolder,
          hasStep: (id, k) => { const s = getUndoSummary(id); return (k === 'undo' ? s.undoCount : s.redoCount) > 0; },
          flush: flushPluginSettings,
          send: (id, k) => { if (k === 'undo') webRTCManager.sendPluginUndo(id); else webRTCManager.sendPluginRedo(id); },
          notify,
        }),
      });
      // Nur behandelte Tasten blockieren.
      if (res === 'done' || res === 'denied') e.preventDefault();
      if (res === 'denied') window.dispatchEvent(new CustomEvent(DECK_NOTICE_EVENT, { detail: DENIED_NOTICE }));
    };
    const onKeyUp = (e: KeyboardEvent) => {
      const side = heldCues.get(e.code);
      if (!side) return;
      heldCues.delete(e.code);
      const index = Number(/^Digit([1-8])$/.exec(e.code)?.[1] ?? 1) - 1;
      window.dispatchEvent(new CustomEvent(DECK_SHORTCUT_EVENT, { detail: { kind: 'hotCue', side, index, event: 'up' } }));
    };
    window.addEventListener('pointerdown', onUse, true);
    window.addEventListener('keydown', onUse, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('pointerdown', onUse, true);
      window.removeEventListener('keydown', onUse, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, []);
  return { helpOpen, closeHelp: () => setHelpOpen(false), notice };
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
      <div style={{ opacity: 0.7, marginTop: 6 }}>Transport und Decks nur als mixerMONK-Halter; Rückgängig/Wiederholen nur für eigene gehaltene Plugins. In Textfeldern gilt das Rückgängig des Browsers.</div>
    </div>
  );
}

/** K3: kurzer Hinweis bei verweigerter Kürzel-/MIDI-Aktion. */
export function ShortcutNotice({ notice }: { notice: string | null }): React.ReactElement | null {
  if (!notice) return null;
  return (
    <div role="status" aria-live="polite" data-testid="shortcut-notice"
      style={{ position: 'fixed', left: '50%', bottom: 16, transform: 'translateX(-50%)', zIndex: 1001,
        background: 'rgba(60,20,20,0.95)', border: '1px solid #a44', borderRadius: 6, padding: '6px 12px', fontSize: 12 }}>
      {notice}
    </div>
  );
}
