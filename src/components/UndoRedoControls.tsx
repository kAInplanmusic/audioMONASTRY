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
    peekUndo,
    peekRedo,
    canUndo,
    canRedo,
    undo,
    redo,
    isHolder,
  } = useUndoRedo(pluginId);

  const locked = !isHolder;

  // Tastenkürzel: nur wenn der Fokus in DIESER Rack-Zeile (#rack-<id>) liegt
  // und nicht in einem Textfeld. Vorher registrierte jede der 16 Zeilen einen
  // globalen Handler mit preventDefault() – das schaltete das native
  // Rückgängigmachen in allen Eingabefeldern ab und hätte ein Strg+Z auf alle
  // gehaltenen Plugins gleichzeitig angewandt (widerspricht TODO H4).
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      const isMac = navigator.platform.includes('Mac');
      const mod = isMac ? e.metaKey : e.ctrlKey;
      if (!mod) return;
      const target = e.target instanceof Element ? e.target : null;
      if (!target || !target.closest(`#rack-${CSS.escape(pluginId)}`)) return;
      if (target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
      const key = e.key.toLowerCase();
      const wantsUndo = key === 'z' && !e.shiftKey;
      const wantsRedo = (key === 'z' && e.shiftKey) || key === 'y';
      if (wantsUndo && !locked && canUndo()) {
        e.preventDefault();
        void undo();
      } else if (wantsRedo && !locked && canRedo()) {
        e.preventDefault();
        void redo();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [pluginId, locked, canUndo, canRedo, undo, redo]);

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