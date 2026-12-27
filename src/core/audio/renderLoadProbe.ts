/**
 * audioMONASTRY · renderLoadProbe (TODO K1 a)
 * ===========================================
 * Host-seitiger Ersatz für ein Zeitbudget im Audio-Thread: Chromium bietet im
 * AudioWorkletGlobalScope kein `performance`. Diese Messung läuft darum im
 * Hauptthread und fasst den Audio-Thread nicht an (kein Code in `process()`).
 *
 * Quellen, in dieser Reihenfolge:
 * 1. `AudioContext.renderCapacity`: gemessene Render-Last (Mittel/Spitze,
 *    Anteil Underruns) direkt vom Browser. Chrome 159 hat sie nicht (mehr),
 *    auch nicht hinter einem Schalter.
 * 2. `AudioContext.playbackStats` (Chrome 159): vom Browser gezählte Aussetzer
 *    der Ausgabe samt Dauer, aber keine Last in %.
 * 3. `getOutputTimestamp()`: Audio-Zeit (= `currentFrame` des Render-Threads)
 *    gegen die Wanduhr. Bleibt die Audio-Zeit mehr als 1,5 Quanten zurück,
 *    wurden Render-Quanten verspätet/verpasst → Zählung, aber keine Last-%.
 * 4. Keine davon: „nicht verfügbar“ – nie eine geschätzte Zahl.
 */

type RenderLoadSource = 'renderCapacity' | 'playbackStats' | 'outputTimestamp' | 'none';
export interface RenderLoadStatus {
  source: RenderLoadSource;
  /** Mittlere/Spitzen-Last 0..1 (nur `renderCapacity`). */
  averageLoad: number | null;
  peakLoad: number | null;
  /** Anteil Underruns 0..1 im letzten Intervall (nur `renderCapacity`). */
  underrunRatio: number | null;
  /** Verspätete/verpasste Render-Quanten, kumuliert (nur `outputTimestamp`). */
  lateQuanta: number | null;
  /** Aussetzer der Ausgabe seit Messbeginn (nur `playbackStats`). */
  underrunEvents: number | null;
  /** Summe ihrer Dauer in Millisekunden (nur `playbackStats`). */
  underrunMs: number | null;
}

interface CapacityEvent { averageLoad: number; peakLoad: number; underrunRatio: number }
interface RenderCapacityLike {
  start(options?: { updateInterval?: number }): void;
  stop(): void;
  addEventListener(type: 'update', listener: (event: CapacityEvent) => void): void;
  removeEventListener(type: 'update', listener: (event: CapacityEvent) => void): void;
}
/** Zähler seit Kontextbeginn; Dauer in Sekunden. */
interface PlaybackStatsLike { readonly underrunEvents: number; readonly underrunDuration: number }
export interface RenderLoadContext {
  sampleRate: number;
  playbackStats?: PlaybackStatsLike;
  renderCapacity?: RenderCapacityLike;
  getOutputTimestamp?: () => { contextTime?: number; performanceTime?: number };
}
export interface RenderLoadDeps {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
}

const QUANTUM = 128;
const NONE: RenderLoadStatus = { source: 'none', averageLoad: null, peakLoad: null, underrunRatio: null, lateQuanta: null, underrunEvents: null, underrunMs: null };
let current: RenderLoadStatus = NONE;
/** Aktueller Stand für perforMONK. */
export function renderLoadStatus(): RenderLoadStatus { return current; }

/** Anzeige-Text „Render-Last“ inkl. Quelle. */
export function formatRenderLoad(s: RenderLoadStatus): { value: string; ok: boolean | undefined; title: string } {
  if (s.source === 'renderCapacity' && s.averageLoad !== null) {
    return { value: `${Math.round(s.averageLoad * 100)} % (Spitze ${Math.round((s.peakLoad ?? 0) * 100)} %)`, ok: (s.peakLoad ?? 0) < 1 && (s.underrunRatio ?? 0) === 0,
      title: `gemessen, Quelle: AudioContext.renderCapacity · Underruns ${Math.round((s.underrunRatio ?? 0) * 1000) / 10} %` };
  }
  if (s.source === 'playbackStats') {
    const n = s.underrunEvents ?? 0;
    return { value: `${n} Aussetzer${n > 0 ? ` (${Math.round(s.underrunMs ?? 0)} ms)` : ''}`, ok: n === 0,
      title: 'gemessen, Quelle: AudioContext.playbackStats (Aussetzer seit Audiostart); keine Last in % verfügbar' };
  }
  if (s.source === 'outputTimestamp') {
    return { value: `${s.lateQuanta ?? 0} verspätete Quanten`, ok: (s.lateQuanta ?? 0) === 0,
      title: 'gemessen, Quelle: getOutputTimestamp (Audio-Zeit gegen Wanduhr); keine Last in % verfügbar' };
  }
  return { value: 'nicht verfügbar', ok: undefined, title: 'Weder renderCapacity, playbackStats noch getOutputTimestamp im Browser' };
}

/** Startet die Messung; gibt eine Stop-Funktion zurück. */
export function startRenderLoadProbe(ctx: RenderLoadContext, deps: RenderLoadDeps = {
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (id) => globalThis.clearInterval(id as ReturnType<typeof setInterval>),
}): () => void {
  if (!ctx) { current = NONE; return () => { /* kein Kontext */ }; }
  const cap = ctx.renderCapacity;
  if (cap && typeof cap.start === 'function' && typeof cap.addEventListener === 'function') {
    current = { ...NONE, source: 'renderCapacity' };
    const onUpdate = (e: CapacityEvent) => {
      current = { ...NONE, source: 'renderCapacity', averageLoad: e.averageLoad, peakLoad: e.peakLoad, underrunRatio: e.underrunRatio };
    };
    cap.addEventListener('update', onUpdate);
    cap.start({ updateInterval: 1 });
    return () => { cap.removeEventListener('update', onUpdate); cap.stop(); current = NONE; };
  }
  const stats = ctx.playbackStats;
  if (stats && typeof stats.underrunEvents === 'number' && typeof stats.underrunDuration === 'number') {
    const events0 = stats.underrunEvents, seconds0 = stats.underrunDuration;
    const read = () => {
      current = { ...NONE, source: 'playbackStats', underrunEvents: stats.underrunEvents - events0, underrunMs: (stats.underrunDuration - seconds0) * 1000 };
    };
    read();
    const id = deps.setInterval(read, 1000);
    return () => { deps.clearInterval(id); current = NONE; };
  }
  const ts = ctx.getOutputTimestamp;
  if (typeof ts !== 'function') { current = NONE; return () => { /* nicht verfügbar */ }; }
  const quantumMs = (QUANTUM / ctx.sampleRate) * 1000;
  let late = 0, lastCtx: number | null = null, lastPerf: number | null = null;
  current = { ...NONE, source: 'outputTimestamp', lateQuanta: 0 };
  const id = deps.setInterval(() => {
    const t = ts.call(ctx);
    if (typeof t?.contextTime !== 'number' || typeof t.performanceTime !== 'number') return;
    if (lastCtx !== null && lastPerf !== null) {
      const dCtx = (t.contextTime - lastCtx) * 1000, dPerf = t.performanceTime - lastPerf;
      // Ruhende Uhr (suspended) ist kein Overload.
      const lag = dPerf - dCtx;
      if (dCtx > 0 && lag > 1.5 * quantumMs) late += Math.round(lag / quantumMs);
    }
    lastCtx = t.contextTime; lastPerf = t.performanceTime;
    current = { ...NONE, source: 'outputTimestamp', lateQuanta: late };
  }, 250);
  return () => { deps.clearInterval(id); current = NONE; };
}
