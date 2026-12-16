import { useEffect, useState, useCallback } from 'react';
import { flushPluginSettings, isPluginSettingsHolder } from '../utils/pluginSettings';
import { webRTCManager } from '../utils/WebRTCManager';

/**
 * Client-Hook für Undo/Redo (Paket H). Der Verlauf liegt ausschließlich auf
 * dem Server (`server/pluginUndoHistory.ts`); der Client kennt nur die
 * Zusammenfassung (Anzahl und Bezeichnung des nächsten Schritts) und sendet
 * `plugin-undo` / `plugin-redo`. Das Ergebnis kommt als normales
 * Settings-Update an alle Nutzer der Session.
 */
export interface UndoSummary {
  pluginId: string;
  undoCount: number;
  redoCount: number;
  undoLabel: string | null;
  redoLabel: string | null;
}

const EMPTY = (pluginId: string): UndoSummary => ({ pluginId, undoCount: 0, redoCount: 0, undoLabel: null, redoLabel: null });

// Nur Arbeitsspeicher; Quelle der Wahrheit ist der Server.
const summaries = new Map<string, UndoSummary>();
const listeners = new Set<(summary: UndoSummary) => void>();

webRTCManager.onPluginUndoState((msg: Partial<UndoSummary> | null) => {
  const pluginId = typeof msg?.pluginId === 'string' ? msg.pluginId : '';
  if (!pluginId) return;
  const summary: UndoSummary = {
    pluginId,
    undoCount: Number(msg?.undoCount) || 0,
    redoCount: Number(msg?.redoCount) || 0,
    undoLabel: typeof msg?.undoLabel === 'string' ? msg.undoLabel : null,
    redoLabel: typeof msg?.redoLabel === 'string' ? msg.redoLabel : null,
  };
  summaries.set(pluginId, summary);
  listeners.forEach((l) => l(summary));
});

/** K3: aktuelle Server-Zusammenfassung (nur Arbeitsspeicher) für das globale Kürzel. */
export function getUndoSummary(pluginId: string): UndoSummary {
  return summaries.get(pluginId) ?? EMPTY(pluginId);
}

export function useUndoRedo(pluginId: string) {
  const [state, setState] = useState<UndoSummary>(() => summaries.get(pluginId) ?? EMPTY(pluginId));
  const summary = state.pluginId === pluginId ? state : (summaries.get(pluginId) ?? EMPTY(pluginId));
  const [isHolder, setIsHolder] = useState(() => isPluginSettingsHolder(pluginId));

  useEffect(() => {
    const listener = (next: UndoSummary) => { if (next.pluginId === pluginId) setState(next); };
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, [pluginId]);

  useEffect(() => {
    const interval = setInterval(() => setIsHolder(isPluginSettingsHolder(pluginId)), 1000);
    return () => clearInterval(interval);
  }, [pluginId]);

  const peekUndo = useCallback(() => (summary.undoCount > 0 ? { label: summary.undoLabel ?? '' } : null), [summary]);
  const peekRedo = useCallback(() => (summary.redoCount > 0 ? { label: summary.redoLabel ?? '' } : null), [summary]);
  const canUndo = useCallback(() => summary.undoCount > 0 && isHolder, [summary.undoCount, isHolder]);
  const canRedo = useCallback(() => summary.redoCount > 0 && isHolder, [summary.redoCount, isHolder]);

  const undo = useCallback(async (): Promise<boolean> => {
    if (!canUndo()) return false;
    // Noch nicht gesendete eigene Änderung zuerst an den Server, damit sie Teil des Verlaufs ist.
    flushPluginSettings(pluginId);
    webRTCManager.sendPluginUndo(pluginId);
    return true;
  }, [pluginId, canUndo]);

  const redo = useCallback(async (): Promise<boolean> => {
    if (!canRedo()) return false;
    flushPluginSettings(pluginId);
    webRTCManager.sendPluginRedo(pluginId);
    return true;
  }, [pluginId, canRedo]);

  return { state: summary, peekUndo, peekRedo, canUndo, canRedo, undo, redo, isHolder };
}
