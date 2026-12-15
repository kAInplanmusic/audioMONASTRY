/**
 * Paket H: serverseitiger Undo/Redo-Verlauf je Plugin (flüchtig wie die übrige
 * Session-Laufzeit). Einträge entstehen aus den angenommenen Plugin-Settings
 * (vorher/nachher). Der Verlauf hängt am Plugin, nicht am Nutzer: ein
 * Halterwechsel behält ihn. Wer undo/redo darf, prüft der Aufrufer (Halter
 * oder gültige Delegation, wie beim Settings-Schreiben).
 */

export type PluginUndoKind = 'user' | 'ai-delegation';

export interface PluginUndoStep {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  userId: string;
  kind: PluginUndoKind;
  label: string;
  startedAt: number;
  updatedAt: number;
  /** Schritt gehört zu einer laufenden Zieh-Geste (H4). */
  gesture?: boolean;
}

export interface PluginUndoSummary {
  pluginId: string;
  undoCount: number;
  redoCount: number;
  undoLabel: string | null;
  redoLabel: string | null;
}

export const PLUGIN_UNDO_MAX_DEPTH = 100;
/** Schreibvorgänge desselben Nutzers innerhalb dieses Fensters = ein Schritt. */
export const PLUGIN_UNDO_COALESCE_MS = 600;
/** H4: eine Geste ohne Ende (Abbruch, Verbindungsverlust) verfällt nach dieser Zeit ohne Schreibvorgang. */
export const PLUGIN_UNDO_GESTURE_IDLE_MS = 30_000;

interface PluginHistory { past: PluginUndoStep[]; future: PluginUndoStep[] }

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function changedKeysLabel(before: Record<string, unknown>, after: Record<string, unknown>): string {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changed = [...keys].filter((key) => !sameJson(before[key], after[key]));
  if (changed.length === 0) return 'Einstellungen';
  const shown = changed.slice(0, 2).join(', ');
  return changed.length > 2 ? `${shown} …` : shown;
}

export class PluginUndoHistory {
  private readonly histories = new Map<string, PluginHistory>();
  private readonly gestures = new Map<string, { userId: string; lastAt: number }>();

  constructor(
    private readonly maxDepth = PLUGIN_UNDO_MAX_DEPTH,
    private readonly coalesceMs = PLUGIN_UNDO_COALESCE_MS,
  ) {}

  private history(pluginId: string): PluginHistory {
    let h = this.histories.get(pluginId);
    if (!h) { h = { past: [], future: [] }; this.histories.set(pluginId, h); }
    return h;
  }

  /**
   * H4: Beginn einer Zieh-Geste (Regler, Pad, XY). Alle Schreibvorgänge dieses
   * Nutzers bis `endGesture` werden genau EIN Schritt – unabhängig von Pausen
   * im Ziehen. Der vorige Schritt wird versiegelt, damit die Geste nicht mit
   * einer früheren Änderung verschmilzt. Berechtigung prüft der Aufrufer.
   */
  beginGesture(pluginId: string, userId: string, now: number): void {
    this.seal(pluginId);
    this.gestures.set(pluginId, { userId, lastAt: now });
  }

  /** Ende der Geste: der Schritt wird versiegelt (nächste Änderung = neuer Schritt). */
  endGesture(pluginId: string, userId: string): void {
    const g = this.gestures.get(pluginId);
    if (!g || g.userId !== userId) return;
    this.gestures.delete(pluginId);
    const last = this.peekUndo(pluginId);
    if (last?.gesture) { last.gesture = false; last.updatedAt = Number.NEGATIVE_INFINITY; }
  }

  private activeGesture(pluginId: string, userId: string, now: number): boolean {
    const g = this.gestures.get(pluginId);
    if (!g) return false;
    if (g.userId !== userId || now - g.lastAt > PLUGIN_UNDO_GESTURE_IDLE_MS) {
      if (now - g.lastAt > PLUGIN_UNDO_GESTURE_IDLE_MS) this.gestures.delete(pluginId);
      return false;
    }
    g.lastAt = now;
    return true;
  }

  /** Neuer angenommener Stand. Ein neuer Schritt löscht den Redo-Stapel. */
  record(pluginId: string, before: Record<string, unknown> | null, after: Record<string, unknown>, userId: string, now: number, kind: PluginUndoKind = 'user'): void {
    const prev = before ?? {};
    if (sameJson(prev, after)) return;
    const h = this.history(pluginId);
    h.future = [];
    const last = h.past[h.past.length - 1];
    const inGesture = kind === 'user' && this.activeGesture(pluginId, userId, now);
    if (inGesture) {
      if (last && last.gesture && last.userId === userId && last.kind === kind) {
        last.after = after;
        last.updatedAt = now;
        last.label = changedKeysLabel(last.before, after);
        if (sameJson(last.before, last.after)) h.past.pop();
        return;
      }
      h.past.push({ before: prev, after, userId, kind, startedAt: now, updatedAt: now, gesture: true, label: changedKeysLabel(prev, after) });
      if (h.past.length > this.maxDepth) h.past.splice(0, h.past.length - this.maxDepth);
      return;
    }
    if (last && !last.gesture && last.userId === userId && last.kind === kind && now - last.updatedAt <= this.coalesceMs) {
      last.after = after;
      last.updatedAt = now;
      last.label = (kind === 'ai-delegation' ? 'KI: ' : '') + changedKeysLabel(last.before, after);
      if (sameJson(last.before, last.after)) h.past.pop();
      return;
    }
    h.past.push({
      before: prev, after, userId, kind, startedAt: now, updatedAt: now,
      label: (kind === 'ai-delegation' ? 'KI: ' : '') + changedKeysLabel(prev, after),
    });
    if (h.past.length > this.maxDepth) h.past.splice(0, h.past.length - this.maxDepth);
  }

  peekUndo(pluginId: string): PluginUndoStep | null {
    const past = this.histories.get(pluginId)?.past;
    return past && past.length > 0 ? past[past.length - 1] : null;
  }

  peekRedo(pluginId: string): PluginUndoStep | null {
    const future = this.histories.get(pluginId)?.future;
    return future && future.length > 0 ? future[future.length - 1] : null;
  }

  /** Nach erfolgreich angewendetem Undo (Stand = step.before). */
  commitUndo(pluginId: string): void {
    const h = this.history(pluginId);
    const step = h.past.pop();
    if (step) { step.gesture = false; h.future.push(step); }
    this.gestures.delete(pluginId);
    this.seal(pluginId);
  }

  /** Nach erfolgreich angewendetem Redo (Stand = step.after). */
  commitRedo(pluginId: string): void {
    const h = this.history(pluginId);
    const step = h.future.pop();
    if (step) { step.updatedAt = Number.NEGATIVE_INFINITY; h.past.push(step); }
    this.gestures.delete(pluginId);
  }

  /** Verhindert, dass der nächste Schreibvorgang mit dem letzten Schritt verschmilzt. */
  seal(pluginId: string): void {
    const last = this.peekUndo(pluginId);
    if (last) last.updatedAt = Number.NEGATIVE_INFINITY;
  }

  summary(pluginId: string): PluginUndoSummary {
    const h = this.histories.get(pluginId);
    return {
      pluginId,
      undoCount: h?.past.length ?? 0,
      redoCount: h?.future.length ?? 0,
      undoLabel: this.peekUndo(pluginId)?.label ?? null,
      redoLabel: this.peekRedo(pluginId)?.label ?? null,
    };
  }

  all(): PluginUndoSummary[] {
    return [...this.histories.keys()].map((id) => this.summary(id));
  }

  clear(): void { this.histories.clear(); this.gestures.clear(); }
}
