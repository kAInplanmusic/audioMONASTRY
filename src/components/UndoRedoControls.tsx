import React, { useCallback } from 'react';
import { useUndoRedo } from '../hooks/useUndoRedo';
import { AmSvg, AM_PATH } from './am/amUi';
import { undoLabelText } from '../utils/undoLabel';
import './UndoRedoControls.css';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

/**
 * UndoRedoControls – Bedienelemente für Undo/Redo im Plugin-Kopf.
 *
 * Tastenkürzel (global, `src/hooks/useShortcuts.tsx`):
 *   • Strg/Cmd + Z          → Undo
 *   • Strg/Cmd + Umschalt + Z, Strg/Cmd + Y → Redo
 *
 * Die Buttons zeigen das Label des jeweils nächsten Schritts an
 * (via `peekUndo` / `peekRedo`). Nur der Lock-Halter darf
 * Undo/Redo ausführen.
 */
export const UndoRedoControls: React.FC<{ pluginId: string }> = ({
  pluginId,
}) => {
  const {
    peekUndo,
    peekRedo,
    canUndo,
    canRedo,
    undo,
    redo,
  } = useUndoRedo(pluginId);

  // Tastenkürzel: global über useShortcuts (K3, zuletzt bedientes eigenes Plugin).

  // Peek-Labels für Tooltip / Button-Text
  const undoEntry = peekUndo();
  const redoEntry = peekRedo();
  const undoLabel = undoLabelText(undoEntry?.label);
  const redoLabel = undoLabelText(redoEntry?.label);

  const handleUndo = useCallback(() => {
    if (canUndo()) undo();
  }, [canUndo, undo]);

  const handleRedo = useCallback(() => {
    if (canRedo()) redo();
  }, [canRedo, redo]);

  return (
    <div className="am-undo-redo" role="group" aria-label="Undo / Redo">
      <button
        type="button"
        className={`am-undo-btn ${!canUndo() ? 'am-disabled' : ''}`}
        onClick={handleUndo}
        disabled={!canUndo()}
        title={undoLabel ? `Rückgängig: ${undoLabel}` : 'Nichts zum Rückgängigmachen'}
        aria-label={undoLabel ? `Rückgängig: ${undoLabel}` : 'Rückgängig'}
        aria-disabled={!canUndo()}
      >
        <AmSvg d={AM_PATH.undo} className="am-undo-icon" />
        <span className="am-undo-label">{undoLabel || '—'}</span>
        <span className="am-undo-hint">{IS_MAC ? '⌘Z' : 'Strg+Z'}</span>
      </button>

      <button
        type="button"
        className={`am-redo-btn ${!canRedo() ? 'am-disabled' : ''}`}
        onClick={handleRedo}
        disabled={!canRedo()}
        title={redoLabel ? `Wiederholen: ${redoLabel}` : 'Nichts zum Wiederholen'}
        aria-label={redoLabel ? `Wiederholen: ${redoLabel}` : 'Wiederholen'}
        aria-disabled={!canRedo()}
      >
        <AmSvg d={AM_PATH.redo} className="am-redo-icon" />
        <span className="am-redo-label">{redoLabel || '—'}</span>
        <span className="am-redo-hint">{IS_MAC ? '⇧⌘Z' : 'Strg+Y'}</span>
      </button>
    </div>
  );
};