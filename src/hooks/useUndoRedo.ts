import { useEffect, useState, useCallback, useRef } from 'react';
import { readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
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
export function useUndoRedo(pluginId: string) {
  const [undoRedoState, setUndoRedoState] = useState<UndoRedoState>({ past: [], future: [] });
  const [isHolder, setIsHolder] = useState(false);
  const userIdRef = useRef(webRTCManager.userId);

  // User-ID aktuell halten
  useEffect(() => {
    userIdRef.current = webRTCManager.userId;
    setIsHolder(webRTCManager.userId ? true : false); // wird durch Lock-Status verfeinert
  }, []);

  // Initiale History lesen
  useEffect(() => {
    const settings = readPluginSettings<Record<string, unknown>>(pluginId);
    const meta = settings?.[UNDO_REDO_META_KEY] as UndoRedoState | undefined;
    if (meta) setUndoRedoState(meta);
  }, [pluginId]);

  // Änderungen von anderen Usern / Server empfangen
  useEffect(() => {
    const unsubscribe = webRTCManager.onPluginSettings((msg: { pluginId?: unknown; settings?: unknown; revision?: number }) => {
      if (msg.pluginId !== pluginId) return;
      const settings = msg.settings as Record<string, unknown> | undefined;
      const meta = settings?.[UNDO_REDO_META_KEY] as UndoRedoState | undefined;
      if (meta) setUndoRedoState(meta);
    });
    return unsubscribe;
  }, [pluginId]);

  // Lock-Status prüfen (vereinheitlicht über PluginManagerContext wäre besser)
  useEffect(() => {
    const checkHolder = () => {
      // webRTCManager hat keine direkte Lock-API, aber PluginManagerContext schon.
      // Hier vereinfacht: wir prüfen via isPluginSettingsHolder aus pluginSettings.ts
      // (das nutzt den zentralen holderCheck aus PluginManagerProvider)
      // TODO: usePluginManager() hook nutzen für echten Lock-Status
    };
    checkHolder();
    const interval = setInterval(checkHolder, 1000);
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
    beforeSnapshot: unknown,
    afterSnapshot: unknown,
    label: string,
    kind: UndoEntryKind = 'user',
    options: { entryId?: string; delegationId?: string } = {}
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