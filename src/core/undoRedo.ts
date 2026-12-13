/**
 * audioMONASTRY · Undo/Redo System (Paket H)
 * ==========================================
 * Server-authoritative history pro Plugin & Halter.
 *
 * Regeln (H2):
 * - Nur der aktuelle Halter darf undo/redo ausführen.
 * - History wandert mit dem Plugin (Tracking-ID), nicht mit dem User.
 * - KI-/Delegationsaktionen sind eigene, benannte Schritte (kind='ai-delegation').
 * - Parameter-Ziehen wird zu EINEM Schritt zusammengefasst (Coalescing via entryId).
 * - Maximale Tiefe: 50 Schritte pro Plugin.
 * - Nutzt PluginInterface.snapshot()/restore()-Vertrag für deterministischen Zustand.
 */

import type { AuthoritativeSession, PluginSettingsEntry } from './session/authoritativeSession';
import type { CanonicalPluginId, PluginSnapshot } from '../plugins/plugin_interface';

export type UndoEntryKind = 'user' | 'ai-delegation' | 'system';

export interface UndoEntry {
  /** Eindeutige ID dieses Schritts (für Coalescing bei Parameter-Ziehen). */
  entryId: string;
  /** Mensch-lesbarer Name für UI-Anzeige („Cutoff geändert“, „AI: Mix generieren“). */
  label: string;
  /** Art des Schritts – steuert Berechtigung & Anzeige. */
  kind: UndoEntryKind;
  /** Plugin, zu dem dieser Schritt gehört (CanonicalPluginId). */
  pluginId: CanonicalPluginId;
  /** Halter-ID zum Zeitpunkt der Erstellung (für Audit). */
  holderId: string;
  /** Serialisierter Plugin-Status VOR dieser Aktion (für Undo). */
  before: PluginSnapshot;
  /** Serialisierter Plugin-Status NACH dieser Aktion (für Redo). */
  after: PluginSnapshot;
  /** Server-Revision bei Erstellung. */
  revision: number;
  /** Unix-Timestamp (ms). */
  timestamp: number;
  /** Optional: ID der Delegation, falls kind === 'ai-delegation'. */
  delegationId?: string;
}

export interface UndoRedoState {
  /** History-Stack (ältester zuerst). Max 50 Einträge. */
  past: UndoEntry[];
  /** Redo-Stack (neuester zuerst). Wird bei neuer Aktion geleert. */
  future: UndoEntry[];
}

/** Optionen für das Undo/Redo-System. */
export interface UndoRedoOptions {
  /** Maximale History-Tiefe pro Plugin (Default: 50). */
  maxDepth?: number;
  /** Coalescing-Fenster für Parameter-Ziehen in ms (Default: 300). */
  coalesceWindowMs?: number;
  /** Aktuelle Server-Zeit (für deterministische Tests). */
  now?: number;
  /**
   * Coalescing-Key für Parameter-Ziehen:
   * Wenn gesetzt, wird mit dem letzten Eintrag zusammengefasst, der denselben Key hat.
   * Dies implementiert explizites Coalescing nur für Parameter-Ziehen, nicht für alle Aktionen.
   */
  coalesceKey?: string;
}

const DEFAULT_MAX_DEPTH = 50;

/**
 * Erzeugt einen neuen Undo-Eintrag mit PluginSnapshot.
 * Wird aufgerufen, NACHDEM die Plugin-Settings erfolgreich geschrieben wurden.
 */
export function createUndoEntry(
  pluginId: CanonicalPluginId,
  holderId: string,
  before: PluginSnapshot,
  after: PluginSnapshot,
  label: string,
  kind: UndoEntryKind = 'user',
  delegationId?: string,
  revision = 0,
  now = Date.now(),
  coalesceKey?: string,
): UndoEntry {
  // Coalesce-Key wird in entryId integriert für spätere Erkennung
  const keyPart = coalesceKey ? `-${coalesceKey}-` : `-${now}-`;
  return {
    entryId: `${pluginId}${keyPart}${Math.random().toString(36).slice(2, 8)}`,
    label,
    kind,
    pluginId,
    holderId,
    before,
    after,
    revision,
    timestamp: now,
    delegationId,
  };
}

/**
 * Prüft, ob der gegebene User der aktuelle Halter des Plugins ist.
 * Nutzt die Locks aus der AuthoritativeSession.
 */
export function isCurrentHolder(
  session: AuthoritativeSession,
  pluginId: CanonicalPluginId,
  userId: string,
  now = Date.now(),
): boolean {
  return session.lockOwner(pluginId, now) === userId;
}

/**
 * Prüft, ob zwei PluginSnapshot gleich sind (für No-Op-Erkennung).
 */
function snapshotsEqual(a: PluginSnapshot, b: PluginSnapshot): boolean {
  if (a.pluginId !== b.pluginId) return false;
  if (a.state !== b.state) return false;
  const aKeys = Object.keys(a.parameters);
  const bKeys = Object.keys(b.parameters);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (a.parameters[k] !== b.parameters[k]) return false;
  }
  // data ist optional
  const aData = a.data;
  const bData = b.data;
  if (!!aData !== !!bData) return false;
  if (aData && bData) {
    const aDataKeys = Object.keys(aData);
    const bDataKeys = Object.keys(bData);
    if (aDataKeys.length !== bDataKeys.length) return false;
    for (const k of aDataKeys) {
      if ((aData as Record<string, unknown>)[k] !== (bData as Record<string, unknown>)[k]) return false;
    }
  }
  return true;
}

/**
 * Fügt einen Undo-Eintrag zur History hinzu (serverseitig).
 * - Nur der aktuelle Halter darf Einträge hinzufügen.
 * - Coalescing: Wenn der letzte Eintrag dieselbe entryId-Basis hat (Parameter-Ziehen),
 *   wird der `after`-Snapshot aktualisiert statt eines neuen Eintrags.
 * - Bei neuer Aktion wird der Redo-Stack geleert.
 * - History wird auf maxDepth begrenzt (älteste Einträge fallen raus).
 */
export function pushUndoEntry(
  session: AuthoritativeSession,
  pluginId: CanonicalPluginId,
  holderId: string,
  beforeSnapshot: PluginSnapshot,
  afterSnapshot: PluginSnapshot,
  label: string,
  options: UndoRedoOptions & { kind?: UndoEntryKind; delegationId?: string } = {},
): { ok: true; state: UndoRedoState; entry?: UndoEntry } | { ok: false; reason: 'not-holder' | 'invalid' | 'no-change' } {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const now = options.now ?? Date.now();
  const kind = options.kind ?? 'user';
  const delegationId = options.delegationId;

  // Berechtigungsprüfung: Nur aktueller Halter darf History schreiben
  if (!isCurrentHolder(session, pluginId, holderId, now)) {
    return { ok: false, reason: 'not-holder' };
  }

  // No-Op-Prüfung: wenn before === after, nichts aufzeichnen
  if (snapshotsEqual(beforeSnapshot, afterSnapshot)) {
    return { ok: false, reason: 'no-change' };
  }

  // History aus Session holen (wir speichern sie in pluginSettings als Metadaten)
  const history = getPluginUndoRedoState(session, pluginId);
  if (!history) {
    return { ok: false, reason: 'invalid' };
  }

  const { past, future } = history;

  // Eintrag erstellen
  const entry: UndoEntry = createUndoEntry(
    pluginId,
    holderId,
    beforeSnapshot,
    afterSnapshot,
    label,
    kind,
    delegationId,
    0,
    now,
    options.coalesceKey,
  );

  // Coalescing: Nur bei explizitem coalesceKey (Parameter-Ziehen)
  // Wenn coalesceKey gesetzt, mit dem letzten Eintrag zusammenfassen, der denselben Key hat
  const canCoalesce =
    !!options.coalesceKey &&
    past.length > 0 &&
    past[past.length - 1].entryId.startsWith(`${pluginId}-${options.coalesceKey}-`);

  let newPast: UndoEntry[];
  if (canCoalesce) {
    // Letzten Eintrag aktualisieren (neuer `after`-Stand, Label behalten)
    newPast = [
      ...past.slice(0, -1),
      { ...past[past.length - 1], after: entry.after, timestamp: now, revision: past[past.length - 1].revision + 1 },
    ];
  } else {
    // Neuen Eintrag anhängen
    newPast = [...past, entry];
  }

  // Tiefe begrenzen
  if (newPast.length > maxDepth) {
    newPast = newPast.slice(-maxDepth);
  }

  // Bei neuer User-Aktion (nicht coalescing) Redo-Stack leeren
  const newState: UndoRedoState = {
    past: newPast,
    future: canCoalesce ? future : [],
  };

  // In Session speichern
  setPluginUndoRedoState(session, pluginId, newState);

  return { ok: true, state: newState, entry: canCoalesce ? undefined : entry };
}

/**
 * Führt Undo aus: stellt den `before`-Snapshot des letzten Eintrags wieder her.
 * - Nur der aktuelle Halter darf undo ausführen.
 * - Verschiebt Eintrag von past nach future.
 */
export function undo(
  session: AuthoritativeSession,
  pluginId: CanonicalPluginId,
  userId: string,
  now = Date.now(),
): { ok: true; snapshot: PluginSnapshot; entry: UndoEntry; state: UndoRedoState } | { ok: false; reason: 'not-holder' | 'empty' | 'invalid' } {
  if (!isCurrentHolder(session, pluginId, userId, now)) {
    return { ok: false, reason: 'not-holder' };
  }

  const history = getPluginUndoRedoState(session, pluginId);
  if (!history || history.past.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  const { past, future } = history;
  const entry = past[past.length - 1];

  // Eintrag von past nach future verschieben
  const newPast = past.slice(0, -1);
  const newFuture = [entry, ...future];

  const newState: UndoRedoState = { past: newPast, future: newFuture };
  setPluginUndoRedoState(session, pluginId, newState);

  return {
    ok: true,
    snapshot: entry.before,
    entry,
    state: newState,
  };
}

/**
 * Führt Redo aus: stellt den `after`-Snapshot des nächsten Eintrags wieder her.
 * - Nur der aktuelle Halter darf redo ausführen.
 * - Verschiebt Eintrag von future nach past.
 */
export function redo(
  session: AuthoritativeSession,
  pluginId: CanonicalPluginId,
  userId: string,
  now = Date.now(),
): { ok: true; snapshot: PluginSnapshot; entry: UndoEntry; state: UndoRedoState } | { ok: false; reason: 'not-holder' | 'empty' | 'invalid' } {
  if (!isCurrentHolder(session, pluginId, userId, now)) {
    return { ok: false, reason: 'not-holder' };
  }

  const history = getPluginUndoRedoState(session, pluginId);
  if (!history || history.future.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  const { past, future } = history;
  const entry = future[0];

  // Eintrag von future nach past verschieben
  const newPast = [...past, entry];
  const newFuture = future.slice(1);

  const newState: UndoRedoState = { past: newPast, future: newFuture };
  setPluginUndoRedoState(session, pluginId, newState);

  return {
    ok: true,
    snapshot: entry.after,
    entry,
    state: newState,
  };
}

/**
 * Liefert den nächsten Undo-Schritt (für UI-Anzeige „Rückgängig: Cutoff geändert“).
 */
export function peekUndo(session: AuthoritativeSession, pluginId: string): UndoEntry | null {
  const history = getPluginUndoRedoState(session, pluginId);
  if (!history || history.past.length === 0) return null;
  return history.past[history.past.length - 1];
}

/**
 * Liefert den nächsten Redo-Schritt.
 */
export function peekRedo(session: AuthoritativeSession, pluginId: string): UndoEntry | null {
  const history = getPluginUndoRedoState(session, pluginId);
  if (!history || history.future.length === 0) return null;
  return history.future[0];
}

/**
 * Liefert die vollständige History für ein Plugin (für Debug/Inspektion).
 */
export function getHistory(session: AuthoritativeSession, pluginId: string): UndoRedoState | null {
  return getPluginUndoRedoState(session, pluginId);
}

/**
 * Prüft, ob Undo möglich ist.
 */
export function canUndo(session: AuthoritativeSession, pluginId: string): boolean {
  const history = getPluginUndoRedoState(session, pluginId);
  return history ? history.past.length > 0 : false;
}

/**
 * Prüft, ob Redo möglich ist.
 */
export function canRedo(session: AuthoritativeSession, pluginId: string): boolean {
  const history = getPluginUndoRedoState(session, pluginId);
  return history ? history.future.length > 0 : false;
}

/**
 * Löscht die History für ein Plugin (z. B. bei Plugin-Reset).
 * Nur der Halter oder System darf löschen.
 */
export function clearHistory(
  session: AuthoritativeSession,
  pluginId: CanonicalPluginId,
  holderId: string,
  force = false,
  now = Date.now(),
): { ok: true } | { ok: false; reason: 'not-holder' } {
  if (!force && !isCurrentHolder(session, pluginId, holderId, now)) {
    return { ok: false, reason: 'not-holder' };
  }
  setPluginUndoRedoState(session, pluginId, { past: [], future: [] });
  return { ok: true };
}

/**
 * Überträgt die History bei Halterwechsel MIT (History wandert mit dem Plugin, nicht mit dem User).
 * Wird aufgerufen, wenn transferLock erfolgreich war.
 * Der neue Halter kann ab sofort undo/redo ausführen.
 */
export function transferHistory(
  session: AuthoritativeSession,
  pluginId: string,
  fromUserId: string,
  toUserId: string,
  now = Date.now(),
): { ok: true; state: UndoRedoState } | { ok: false; reason: 'not-owner' | 'invalid' } {
  // Prüfen: fromUserId muss aktueller Halter SEIN (vor dem Transfer)
  const currentOwner = session.lockOwner(pluginId, now);
  if (currentOwner !== fromUserId) {
    return { ok: false, reason: 'not-owner' };
  }

  const history = getPluginUndoRedoState(session, pluginId);
  if (!history) {
    return { ok: false, reason: 'invalid' };
  }

  // History bleibt erhalten – nur die Berechtigung wechselt mit dem Lock
  // Keine Modifikation der History nötig, da isCurrentHolder() den neuen Halter prüft
  return { ok: true, state: history };
}

// ---------------------------------------------------------------------------
// Interne Hilfsfunktionen: History in der Session speichern
// ---------------------------------------------------------------------------

/** Interner Key für Undo/Redo-Metadaten in pluginSettings. */
const UNDO_REDO_META_KEY = '__undoRedo';

/**
 * Holt den Undo/Redo-State für ein Plugin aus der Session.
 * Liefert leeren Stack, wenn kein Eintrag existiert (kein Error).
 */
function getPluginUndoRedoState(session: AuthoritativeSession, pluginId: string): UndoRedoState | null {
  const settings = session.getPluginSettings(pluginId);
  if (!settings) return { past: [], future: [] };
  const meta = (settings.settings as Record<string, unknown>)[UNDO_REDO_META_KEY];
  if (!meta || typeof meta !== 'object') return { past: [], future: [] };
  return meta as UndoRedoState;
}

/**
 * Speichert den Undo/Redo-State für ein Plugin in der Session.
 * Nutzt intern pluginSettings für Persistenz über Redis/Session-Snapshot.
 */
function setPluginUndoRedoState(session: AuthoritativeSession, pluginId: string, state: UndoRedoState): void {
  const existing = session.getPluginSettings(pluginId);
  const settings = existing?.settings ?? {};
  const meta = { ...settings, [UNDO_REDO_META_KEY]: state };
  // Interner Zugriff auf private pluginSettings Map (TypeScript private ist nur compile-time)
  // Dies vermeidet Revision-Inkrement und Autorisierungsprüfung für Metadaten
  const pluginSettingsMap = (session as any).pluginSettings as Map<string, PluginSettingsEntry>;
  pluginSettingsMap.set(pluginId, {
    settings: meta,
    revision: existing?.revision ?? 0,
    updatedBy: existing?.updatedBy ?? 'system',
    updatedAt: existing?.updatedAt ?? Date.now(),
  });
}

