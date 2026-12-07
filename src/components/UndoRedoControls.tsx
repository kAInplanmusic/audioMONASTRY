import React, { useEffect, useCallback } from 'react';
import { useUndoRedo } from '../hooks/useUndoRedo';
import { AmSvg, AM_PATH } from './am/amUi';
import './UndoRedoControls.css';

/**
 * UndoRedoControls – Bedienelemente für Undo/Redo im Plugin-Kopf.
 *
 * Tastenkürzel:
 *   • Strg/Cmd + Z          → Undo
 *   • Shift + Cmd + Z
 *   • Strg/Cmd + Y          → Redo
 *
 * Die Buttons zeigen das Label des jeweils nächsten Schritts an
 * (via `peekUndo` / `peekRedo`). Nur der Lock-Halter darf
 * Undo/Redo ausführen.
 */
export const UndoRedoControls: React.FC<{ pluginId: string }> = ({
  pluginId,
}) => {
  const {
    state: undoRedoState,
    peekUndo,
    peekRedo,
    canUndo,
    canRedo,
    undo,
    redo,
    isHolder,
  } = useUndoRedo(pluginId);

  const locked = !isHolder;

  // Tastenkürzel global registrieren
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Nur reagieren, wenn Modifier + Z/Y gedrückt wird
      const isMac = navigator.platform.includes('Mac');
      const mod = isMac ? e.metaKey : e.ctrlKey;

      if (!mod) return;

      // Undo: Ctrl/Cmd + Z (ohne Shift)
      if (e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        if (!locked && canUndo()) {
          undo();
        }
        return;
      }

      // Redo: Shift + Cmd/Ctrl + Z  ODER  Ctrl/Cmd + Y
      if (
        (e.key.toLowerCase() === 'z' && e.shiftKey) ||
        e.key.toLowerCase() === 'y'
      ) {
        e.preventDefault();
        if (!locked && canRedo()) {
          redo();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [pluginId, locked, undoRedoState.past.length, undoRedoState.future.length, canUndo, canRedo, undo, redo]);

  // Peek-Labels für Tooltip / Button-Text
  const undoEntry = peekUndo();
  const redoEntry = peekRedo();
  const undoLabel = undoEntry?.label;
  const redoLabel = redoEntry?.label;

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
        <span className="am-undo-hint">⌘Z</span>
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
        <span className="am-redo-hint">{navigator.platform.includes('Mac') ? '⇧⌘Z' : '⌘Y'}</span>
      </button>
    </div>
  );
};