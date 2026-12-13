/**
 * audioMONASTRY · workletWatchdog (TODO K1)
 * ==========================================
 * Watchdog je V2-Quellkanal im AudioWorklet-Thread. Prüft pro Block den
 * Quellpuffer eines Kanals auf
 *   - NaN/±Infinity (sofortiger Auslöser),
 *   - Dauer-Clipping: |x| >= 1 in mehr als `clipBlocks` aufeinanderfolgenden
 *     Blöcken (Standard ~200 ms); kurze Spitzen lösen nicht aus.
 *
 * Zeitbudget je Plugin wird hier bewusst NICHT geprüft: im
 * AudioWorkletGlobalScope ist `performance` nicht garantiert vorhanden, und
 * `Date.now()` (1 ms Auflösung) ist bei 128 Frames (2,67 ms @48 kHz) für eine
 * Messung je Quelle unbrauchbar. Die Blocklücken-Messung des Prozessors
 * (`currentFrame`) bleibt der einzige ehrliche Deadline-Nachweis.
 *
 * Ausgelöst → Kanal ist im Bypass (der Aufrufer speist Stille ein; NaN
 * erreicht so nie den Mix). Die Meldung wird genau einmal je Auslösung
 * vorgemerkt (`takeReport`). Zurückgesetzt wird nur über `reset()` (explizite
 * Nutzeraktion). Alles vorallokiert, keine Allokation in `check()`.
 */

export const WATCHDOG_REASON_NONE = 0;
export const WATCHDOG_REASON_NAN = 1;
export const WATCHDOG_REASON_CLIP = 2;
export type WatchdogReason = 'nan' | 'clip';

/** Standard-Haltezeit für Dauer-Clipping. */
export const WATCHDOG_CLIP_HOLD_MS = 200;

export function watchdogReasonName(code: number): WatchdogReason | null {
  if (code === WATCHDOG_REASON_NAN) return 'nan';
  if (code === WATCHDOG_REASON_CLIP) return 'clip';
  return null;
}

export class WorkletWatchdog {
  readonly clipBlocks: number;
  private readonly tripped: Uint8Array;
  private readonly reason: Uint8Array;
  private readonly pending: Uint8Array;
  private readonly clipRun: Int32Array;

  constructor(channelCount: number, sampleRate: number, blockSize = 128, clipHoldMs = WATCHDOG_CLIP_HOLD_MS) {
    this.tripped = new Uint8Array(channelCount);
    this.reason = new Uint8Array(channelCount);
    this.pending = new Uint8Array(channelCount);
    this.clipRun = new Int32Array(channelCount);
    this.clipBlocks = Math.max(1, Math.ceil((clipHoldMs / 1000) * sampleRate / blockSize));
  }

  isBypassed(idx: number): boolean {
    return this.tripped[idx] === 1;
  }

  reasonOf(idx: number): number {
    return this.reason[idx];
  }

  /**
   * Prüft einen Block. Rückgabe `true` = Kanal ist (jetzt oder schon) im
   * Bypass; der Aufrufer ersetzt die Quelle durch Stille.
   */
  check(idx: number, block: readonly Float32Array[] | null | undefined, length: number): boolean {
    if (this.tripped[idx] === 1) return true;
    if (!block) { this.clipRun[idx] = 0; return false; }
    let clipped = false;
    for (let k = 0; k < block.length; k++) {
      const ch = block[k];
      if (!ch) continue;
      const n = length < ch.length ? length : ch.length;
      for (let i = 0; i < n; i++) {
        const x = ch[i];
        // x - x ist für NaN/±Inf NaN, sonst 0.
        if (x - x !== 0) return this.trip(idx, WATCHDOG_REASON_NAN);
        if (x >= 1 || x <= -1) clipped = true;
      }
    }
    if (!clipped) { this.clipRun[idx] = 0; return false; }
    this.clipRun[idx]++;
    if (this.clipRun[idx] > this.clipBlocks) return this.trip(idx, WATCHDOG_REASON_CLIP);
    return false;
  }

  private trip(idx: number, reason: number): boolean {
    this.tripped[idx] = 1;
    this.reason[idx] = reason;
    this.pending[idx] = 1;
    this.clipRun[idx] = 0;
    return true;
  }

  /** Nächster Kanal mit ausstehender Meldung (einmalig) oder -1. */
  takeReport(): number {
    for (let i = 0; i < this.pending.length; i++) {
      if (this.pending[i] === 1) { this.pending[i] = 0; return i; }
    }
    return -1;
  }

  /** Bypass aufheben (nur durch ausdrückliche Nutzeraktion). */
  reset(idx: number): void {
    if (idx < 0 || idx >= this.tripped.length) return;
    this.tripped[idx] = 0;
    this.reason[idx] = WATCHDOG_REASON_NONE;
    this.pending[idx] = 0;
    this.clipRun[idx] = 0;
  }
}

/** Anzeigetext der Watchdog-Meldung (für alle Session-Nutzer gleich). */
export function watchdogNoticeText(channel: string, reason: WatchdogReason): string {
  const why = reason === 'nan' ? 'ungültige Werte (NaN/Inf)' : 'Dauer-Clipping';
  return `Watchdog: Quelle ${channel} wegen ${why} automatisch in Bypass gesetzt.`;
}
