/**
 * audioMONASTRY · Klick-Angleich der Nicht-Halter an das hörbare Main (TODO I1)
 * =============================================================================
 * Folger-Geräte legen Metronom/Count-in auf die gemeinsame Phase in Serverzeit.
 * Hörbar ist Main bei ihnen aber erst nach der Laufzeit des Pfads, den sie
 * TATSÄCHLICH hören. Deshalb hängt der Versatz am aktiven Hörpfad
 * (AGENTS.md 1.3: gemessen, angezeigt, ausgeglichen – nie versteckt):
 *
 * - `backend`: Backend-Main-Stream (WS, R9/R10). Gemessen = Ausspielzeit
 *   (Serverzeit) − Server-Zeitstempel des Pakets; ohne Messung gilt der
 *   konfigurierte Main-Vorlauf (1 s) – nur auf diesem Pfad.
 * - `webrtc`: privater Main-Monitor (WebRTC/Opus vom mixerMONK-Halter).
 *   Gemessen = Jitterpuffer-Verzögerung + RTT/2 aus getStats; ohne Messung
 *   0 ms und „nicht angeglichen“ (kein geratener Wert).
 * - `none`: kein Main-Empfang → 0 ms, „nicht angeglichen“.
 *
 * Messungen werden geglättet und je Messung begrenzt nachgeführt; veraltete
 * Messungen verfallen. Nur Main-Thread-Zahlen im Arbeitsspeicher.
 */

/** R10: 1 s Main-Vorlauf im Backend (nur für den Backend-Main-Pfad). */
export const CONFIGURED_MAIN_LEAD_MS = 1000;
export const MAX_PLAYOUT_DELAY_MS = 5000;
export const PLAYOUT_SMOOTHING = 0.1;
export const MAX_STEP_PER_SAMPLE_MS = 20;
export const MEASUREMENT_STALE_MS = 5000;

export type MainListenPath = 'backend' | 'webrtc' | 'none';
export type ClickAlignSource = 'gemessen' | 'konfiguriert' | 'nicht angeglichen';
export interface ClickAlignment { delayMs: number; source: ClickAlignSource }

/** Geglättete Messung eines Pfads; `configuredMs === null` → kein Ersatzwert. */
export class MainPlayoutDelayEstimator {
  private smoothed: number | null = null;
  private lastAt = -Infinity;

  constructor(private readonly configuredMs: number | null = CONFIGURED_MAIN_LEAD_MS) {}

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
    if (this.configuredMs !== null) return { delayMs: this.configuredMs, source: 'konfiguriert' };
    return { delayMs: 0, source: 'nicht angeglichen' };
  }

  reset(): void { this.smoothed = null; this.lastAt = -Infinity; }
}

/** Gerätweiter Stand: Hörpfad + je Pfad eine Schätzung (nur Arbeitsspeicher). */
export class MainClickAlign {
  path: MainListenPath = 'none';
  readonly backend = new MainPlayoutDelayEstimator(CONFIGURED_MAIN_LEAD_MS);
  readonly webrtc = new MainPlayoutDelayEstimator(null);

  setPath(path: MainListenPath): void {
    if (path === this.path) return;
    this.path = path;
  }

  current(nowMs: number): ClickAlignment {
    if (this.path === 'backend') return this.backend.current(nowMs);
    if (this.path === 'webrtc') return this.webrtc.current(nowMs);
    return { delayMs: 0, source: 'nicht angeglichen' };
  }

  reset(): void { this.path = 'none'; this.backend.reset(); this.webrtc.reset(); }
}

export const mainClickAlign = new MainClickAlign();

/** Welcher Main-Pfad ist auf diesem Gerät gerade hörbar? */
export function resolveMainListenPath(input: {
  backendPlaying: boolean; privateMonitorReceiving: boolean; mainAudible: boolean;
}): MainListenPath {
  if (!input.mainAudible) return 'none';
  if (input.backendPlaying) return 'backend';
  if (input.privateMonitorReceiving) return 'webrtc';
  return 'none';
}

/** Zähler eines eingehenden Audio-RTP-Stroms (getStats `inbound-rtp`). */
export interface WebRtcPlayoutSample { jitterBufferDelay: number; jitterBufferEmittedCount: number; roundTripTimeS: number | null }

/**
 * WebRTC-Ausspielverzögerung (ms) aus zwei Stichproben: mittlere
 * Jitterpuffer-Verzögerung im Intervall + RTT/2. Ohne Delta → null.
 */
export function webRtcPlayoutDelayMs(prev: WebRtcPlayoutSample | null, next: WebRtcPlayoutSample): number | null {
  if (!prev) return null;
  const emitted = next.jitterBufferEmittedCount - prev.jitterBufferEmittedCount;
  const delay = next.jitterBufferDelay - prev.jitterBufferDelay;
  if (!(emitted > 0) || !(delay >= 0)) return null;
  const oneWay = next.roundTripTimeS !== null && Number.isFinite(next.roundTripTimeS) ? next.roundTripTimeS * 500 : 0;
  return (delay / emitted) * 1000 + oneWay;
}

export function formatClickAlignment(a: ClickAlignment): string {
  if (a.source === 'nicht angeglichen') return 'Klick nicht an Main angeglichen (keine Messung)';
  return `Klick +${Math.round(a.delayMs)} ms an Main angeglichen (${a.source})`;
}
