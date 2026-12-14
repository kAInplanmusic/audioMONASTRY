/**
 * audioMONASTRY · Empfänger-Glättung automatisierter Parameter (TODO J4)
 * ======================================================================
 * Der Halter wertet Lanes mit 50 Hz aus, schreibt die Session aber höchstens
 * mit 10 Hz. Andere Geräte bekämen daher 100-ms-Stufen. Hier wird ein neuer
 * Stand für die Pfade AKTIVER Lanes (`automatedParameterPaths`) kurz vom
 * zuletzt angewendeten Wert zum Zielwert gerampt (Standard 100 ms = Sendetakt).
 *
 * - Nur Pfade mit aktiver Lane: diskrete Zahlen (Auswahl-Index usw.) werden
 *   nie interpoliert.
 * - Steuerrate im Main-Thread (Timer des Aufrufers), nie in `process()`; die
 *   Engine-Setter erhalten Zwischenwerte wie bei einer Reglerbewegung.
 * - Neues Ziel während einer Rampe: Start = aktueller Zwischenwert (kein Sprung).
 *
 * Reines Modul ohne DOM/Timer, testbar.
 */
import { readPath, writePath } from './automationPlayback';
import { automatedParameterPaths } from './automationSession';

export const AUTOMATION_RECEIVE_RAMP_MS = 100;
export const AUTOMATION_RECEIVE_FRAME_MS = 20;

type Settings = Record<string, unknown>;

interface Segment { path: string; from: number; to: number }

export class AutomationReceiveRamp {
  private segments: Segment[] = [];
  private target: Settings | null = null;
  private startMs = 0;
  private lastFrame: Settings | null = null;

  constructor(private readonly durationMs = AUTOMATION_RECEIVE_RAMP_MS) {}

  get active(): boolean { return this.target !== null; }

  /**
   * Neuer Ziel-Stand. Rückgabe: sofort anzuwendender Stand (erster Frame bzw.
   * Ziel, wenn nichts zu rampen ist). `previous` = zuletzt angewendeter Stand.
   */
  start(previous: Settings | null, next: Settings, nowMs: number): Settings {
    const base = this.target ? this.lastFrame : previous;
    this.segments = [];
    this.target = null;
    if (!base || this.durationMs <= 0) return (this.lastFrame = next);
    for (const path of automatedParameterPaths(next)) {
      const from = readPath(base, path);
      const to = readPath(next, path);
      if (from === null || to === null || from === to) continue;
      this.segments.push({ path, from, to });
    }
    if (this.segments.length === 0) return (this.lastFrame = next);
    this.target = next;
    this.startMs = nowMs;
    return this.frameAt(nowMs) ?? next;
  }

  /** Zwischenstand zur Zeit `nowMs`; `null`, wenn keine Rampe läuft. Letzter Frame = Ziel. */
  frameAt(nowMs: number): Settings | null {
    const target = this.target;
    if (!target) return null;
    const k = Math.min(1, Math.max(0, (nowMs - this.startMs) / this.durationMs));
    if (k >= 1) {
      this.target = null;
      this.segments = [];
      return (this.lastFrame = target);
    }
    let frame: Settings = target;
    for (const s of this.segments) frame = writePath(frame, s.path, s.from + (s.to - s.from) * k) ?? frame;
    return (this.lastFrame = frame);
  }

  /** Rampe abbrechen (lokaler Stand, Halterwechsel). */
  cancel(current: Settings | null): void {
    this.target = null;
    this.segments = [];
    this.lastFrame = current;
  }
}
