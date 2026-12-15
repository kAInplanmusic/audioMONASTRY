/**
 * audioMONASTRY · Drosselung der Hintergrundanalyse (TODO G6).
 *
 * Die Analyse (BPM/Key/Energie) läuft als Generator in kleinen Stücken. Zwischen
 * den Stücken gibt `throttleAnalysis()` die Event-Loop frei (requestIdleCallback,
 * sonst setTimeout) und hält ganz an, solange Aufnahme oder Transport-Wiedergabe
 * aktiv sind. Ergebnis ist identisch mit dem ungedrosselten Lauf (`runToEnd`),
 * weil beide denselben Generator ausführen.
 *
 * Nur Arbeitsspeicher, nichts auf dem Gerät.
 */

type BusyProbe = () => boolean;
const probes = new Set<BusyProbe>();

/** Registriert eine Abfrage „läuft gerade Wiedergabe/Aufnahme?“; gibt Abmelder zurück. */
export function registerAnalysisBusyProbe(probe: BusyProbe): () => void {
  probes.add(probe);
  return () => { probes.delete(probe); };
}

/** Meldet eine aktive Aufnahme; der Rückgabewert beendet die Meldung (idempotent). */
export function markRecordingActive(): () => void {
  const off = registerAnalysisBusyProbe(() => true);
  return off;
}

export function isAnalysisBlocked(): boolean {
  for (const p of probes) {
    try { if (p()) return true; } catch { /* defekte Probe blockiert nicht */ }
  }
  return false;
}

export interface ThrottleOptions {
  /** Pause zwischen zwei Stücken in ms (Default 4). */
  pauseMs?: number;
  /** Prüfintervall, solange Wiedergabe/Aufnahme läuft (Default 250 ms). */
  busyPollMs?: number;
  /** Für Tests: eigene Wartefunktion. */
  wait?: (ms: number) => Promise<void>;
  isBlocked?: () => boolean;
  onChunk?: (chunkIndex: number) => void;
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const g = globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
    if (ms <= 0 && typeof g.requestIdleCallback === 'function') {
      g.requestIdleCallback(() => resolve(), { timeout: 50 });
    } else {
      setTimeout(resolve, Math.max(0, ms));
    }
  });
}

/** Führt einen Analyse-Generator ohne Pausen bis zum Ende aus (Referenz). */
export function runToEnd<T>(gen: Generator<void, T, void>): T {
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
  }
}

/**
 * Führt einen Analyse-Generator gedrosselt aus: nach jedem Stück (`yield`)
 * Event-Loop freigeben, bei Wiedergabe/Aufnahme komplett pausieren.
 */
export async function throttleAnalysis<T>(gen: Generator<void, T, void>, opts: ThrottleOptions = {}): Promise<T> {
  const wait = opts.wait ?? defaultWait;
  const blocked = opts.isBlocked ?? isAnalysisBlocked;
  const pauseMs = opts.pauseMs ?? 4;
  const busyPollMs = opts.busyPollMs ?? 250;
  let chunk = 0;
  for (;;) {
    while (blocked()) await wait(busyPollMs);
    const r = gen.next();
    if (r.done) return r.value;
    opts.onChunk?.(chunk++);
    await wait(pauseMs);
  }
}

/**
 * Wartet, bis keine Wiedergabe/Aufnahme mehr läuft (G6) – vor dem Dekodieren,
 * damit `decodeAudioData` nicht während einer Aufnahme anläuft.
 */
export async function waitUntilAnalysisAllowed(opts: Pick<ThrottleOptions, 'wait' | 'isBlocked' | 'busyPollMs'> = {}): Promise<void> {
  const wait = opts.wait ?? defaultWait;
  const blocked = opts.isBlocked ?? isAnalysisBlocked;
  while (blocked()) await wait(opts.busyPollMs ?? 250);
}
