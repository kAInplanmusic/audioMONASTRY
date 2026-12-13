import { useEffect, useState, useCallback, useRef } from 'react';
import { isPluginSettingsHolder, readPluginSettings } from '../utils/pluginSettings';
import { webRTCManager } from '../utils/WebRTCManager';
import type { UndoEntry, UndoRedoState, UndoEntryKind } from '../core/undoRedo';

const UNDO_REDO_META_KEY = '__undoRedo';

/**
 * Client-seitiger Hook für Undo/Redo.
 * Liest die History aus den Plugin-Settings (Meta-Key `__undoRedo`)
 * und abonniert Änderungen via WebRTC.
 *
 * Die eigentlichen Undo/Redo-Operationen werden an den Server delegiert
 * (Server führt `undoRedo.undo/redo` aus und broadcastet den neuen Stand).
 */
function readHistory(pluginId: string): UndoRedoState {
  const settings = readPluginSettings<Record<string, unknown>>(pluginId);
  const meta = settings?.[UNDO_REDO_META_KEY] as UndoRedoState | undefined;
  return meta ?? { past: [], future: [] };
}

export function useUndoRedo(pluginId: string) {
  // History pro Plugin; beim Plugin-Wechsel wird sie neu gelesen (State-Ableitung
  // während des Renderns statt setState im Effect).
  const [history, setHistory] = useState(() => ({ pluginId, state: readHistory(pluginId) }));
  const undoRedoState = history.pluginId === pluginId ? history.state : readHistory(pluginId);
  if (history.pluginId !== pluginId) setHistory({ pluginId, state: undoRedoState });
  const setUndoRedoState = useCallback(
    (state: UndoRedoState) => setHistory({ pluginId, state }),
    [pluginId],
  );
  // Echter Halterstatus aus dem zentralen Lock (vorher: jeder Nutzer mit
  // userId galt als Halter, der Prüf-Timer war leer).
  const [isHolder, setIsHolder] = useState(() => isPluginSettingsHolder(pluginId));
  const userIdRef = useRef(webRTCManager.userId);

  // Änderungen von anderen Usern / Server empfangen
  useEffect(() => {
    const unsubscribe = webRTCManager.onPluginSettings((msg: { pluginId?: unknown; settings?: unknown; revision?: number }) => {
      if (msg.pluginId !== pluginId) return;
      const settings = msg.settings as Record<string, unknown> | undefined;
      const meta = settings?.[UNDO_REDO_META_KEY] as UndoRedoState | undefined;
      if (meta) setUndoRedoState(meta);
    });
    return unsubscribe;
  }, [pluginId, setUndoRedoState]);

  useEffect(() => {
    userIdRef.current = webRTCManager.userId;
    const interval = setInterval(() => setIsHolder(isPluginSettingsHolder(pluginId)), 1000);
    return () => clearInterval(interval);
  }, [pluginId]);

  /** Liefert den nächsten Undo-Schritt (für UI-Label). */
  const peekUndo = useCallback((): UndoEntry | null => {
    const { past } = undoRedoState;
    return past.length > 0 ? past[past.length - 1] : null;
  }, [undoRedoState]);

  /** Liefert den nächsten Redo-Schritt. */
  const peekRedo = useCallback((): UndoEntry | null => {
    const { future } = undoRedoState;
    return future.length > 0 ? future[0] : null;
  }, [undoRedoState]);

  /** Prüft, ob Undo möglich ist. */
  const canUndo = useCallback((): boolean => {
    return undoRedoState.past.length > 0 && isHolder;
  }, [undoRedoState.past.length, isHolder]);

  /** Prüft, ob Redo möglich ist. */
  const canRedo = useCallback((): boolean => {
    return undoRedoState.future.length > 0 && isHolder;
  }, [undoRedoState.future.length, isHolder]);

  /** Sendet Undo-Anfrage an den Server. */
  const undo = useCallback(async (): Promise<boolean> => {
    if (!canUndo()) return false;
    const userId = userIdRef.current;
    if (!userId) return false;

    webRTCManager.sendPluginUndo(pluginId);
    return true;
  }, [pluginId, canUndo]);

  /** Sendet Redo-Anfrage an den Server. */
  const redo = useCallback(async (): Promise<boolean> => {
    if (!canRedo()) return false;
    const userId = userIdRef.current;
    if (!userId) return false;

    webRTCManager.sendPluginRedo(pluginId);
    return true;
  }, [pluginId, canRedo]);

  /** Erstellt einen neuen History-Eintrag (von Terminals aufgerufen nach Settings-Änderung). */
  const pushEntry = useCallback((
    _beforeSnapshot: unknown,
    _afterSnapshot: unknown,
    _label: string,
    _kind: UndoEntryKind = 'user',
    _options: { entryId?: string; delegationId?: string } = {}
  ) => {
    // Wird vom Server gemacht (pushUndoEntry in undoRedo.ts)
    // Client kann hier nur optimistisch UI aktualisieren, aber Source of Truth ist Server
  }, []);

  return {
    state: undoRedoState,
    peekUndo,
    peekRedo,
    canUndo,
    canRedo,
    undo,
    redo,
    pushEntry,
    isHolder,
  };
}

/** Typ-Export für Komponenten. */
export type UseUndoRedoReturn = ReturnType<typeof useUndoRedo>;