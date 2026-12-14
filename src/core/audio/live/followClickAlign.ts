/**
 * audioMONASTRY · Klick-Angleich der Nicht-Halter an das hörbare Main (TODO I1)
 * =============================================================================
 * Folger-Geräte legen Metronom/Count-in auf die gemeinsame Phase in Serverzeit.
 * Das Main hören sie aber erst nach Vorlauf + Transport + Puffer. Deshalb wird
 * der Folger-Klick um die Main-Ausspielverzögerung dieses Geräts verschoben
 * (AGENTS.md 1.3: gemessen, angezeigt, ausgeglichen – nie versteckt).
 *
 * - Gemessen: Ausspielzeitpunkt (Serverzeit) minus Server-Zeitstempel eines
 *   Main-Pakets, gemeldet vom Backend-Main-Player. Geglättet und je Messung
 *   begrenzt nachgeführt; veraltete Messungen fallen auf den konfigurierten Wert.
 * - Konfiguriert: der Backend-Main-Vorlauf (R10: 1 s), sichtbar als solcher.
 * Nur Main-Thread-Zahlen; kein Speicher auf dem Gerät, keine Main-Latenz.
 */

/** R10: 1 s Main-Vorlauf im Backend. */
export const CONFIGURED_MAIN_LEAD_MS = 1000;
/** Plausibler Bereich einer Messung. */
export const MAX_PLAYOUT_DELAY_MS = 5000;
/** Glättungsfaktor (EMA) und maximale Änderung je Messung. */
export const PLAYOUT_SMOOTHING = 0.1;
export const MAX_STEP_PER_SAMPLE_MS = 20;
/** Ohne frische Messung gilt nach dieser Zeit wieder der konfigurierte Wert. */
export const MEASUREMENT_STALE_MS = 5000;

export type ClickAlignSource = 'gemessen' | 'konfiguriert';
export interface ClickAlignment { delayMs: number; source: ClickAlignSource }

export class MainPlayoutDelayEstimator {
  private smoothed: number | null = null;
  private lastAt = -Infinity;

  constructor(private readonly configuredMs = CONFIGURED_MAIN_LEAD_MS) {}

  /** Eine Messung (ms) zur lokalen Zeit `nowMs`; Unplausibles wird verworfen. */
  report(delayMs: number, nowMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > MAX_PLAYOUT_DELAY_MS) return;
    if (this.smoothed === null || nowMs - this.lastAt > MEASUREMENT_STALE_MS) {
      this.smoothed = delayMs;
    } else {
      const step = (delayMs - this.smoothed) * PLAYOUT_SMOOTHING;
      this.smoothed += Math.max(-MAX_STEP_PER_SAMPLE_MS, Math.min(MAX_STEP_PER_SAMPLE_MS, step));
    }
    this.lastAt = nowMs;
  }

  current(nowMs: number): ClickAlignment {
    if (this.smoothed !== null && nowMs - this.lastAt <= MEASUREMENT_STALE_MS) {
      return { delayMs: this.smoothed, source: 'gemessen' };
    }
    return { delayMs: this.configuredMs, source: 'konfiguriert' };
  }

  reset(): void { this.smoothed = null; this.lastAt = -Infinity; }
}

/** Gerätweite Schätzung (nur Arbeitsspeicher). */
export const mainPlayoutDelay = new MainPlayoutDelayEstimator();

/** Anzeige für „Dein Monitor“. */
export function formatClickAlignment(a: ClickAlignment): string {
  return `Klick +${Math.round(a.delayMs)} ms an Main angeglichen (${a.source})`;
}
