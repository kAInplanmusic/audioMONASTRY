/**
 * Main-Pegel – EIN Abgriff am hörbaren Ausgang für die ganze Oberfläche
 * ==========================================================================
 * Mastergraph, Mixer und die Mini-Pegel der Plugin-Streifen lesen denselben
 * Wert. Die Quelle ist seit RT-AUDIT-P0-005 das Mess-SAB des V2-Sinks
 * (`audioEngine.readMeterValues`), in das der AudioWorklet Peak/True-Peak/RMS/
 * LUFS/Korrelation schreibt – kein Analyser-Knoten mehr, keine 60-ms-Abfrage
 * mit Sample-Verlust.
 *
 * Gelesen wird bei jedem Bild (Peak-Hold über ~20 ms, kein Spitzenwert geht
 * verloren), gemeldet höchstens 30-mal je Sekunde: mehr sieht man an einem Pegel
 * nicht, und jedes gezeichnete Bild nimmt dem Ton Rechenzeit.
 */
import { audioEngine } from '../../utils/audioEngine';

export interface MainLevel {
  /** 0..1 (−48 dB … 0 dB) */
  level: number;
  /** Spitzenwert mit langsamem Abfall, 0..1 */
  peak: number;
  /** linearer Spitzenwert des letzten ~20 ms (0..1) – für Wellenform-Verläufe */
  raw: number;
}

const SILENT: MainLevel = { level: 0, peak: 0, raw: 0 };
let current: MainLevel = SILENT;
const listeners = new Set<() => void>();
let raf = 0;
/** Etwas unter 33 ms: jedes zweite Bild bei 60 Hz, auch wenn eines früh kommt. */
export const DISPLAY_STEP_MS = 30;
let shown = -Infinity;
let held = 0;

function tick(now: number): void {
  raf = window.requestAnimationFrame(tick);
  const v = audioEngine.readMeterValues();
  if (!v) return;
  held = Math.max(held, v.peakHoldL, v.peakHoldR);
  if (now - shown < DISPLAY_STEP_MS) return;
  // Abfall der Spitze wie bisher: 0,02 je 1/60 s.
  const fall = Math.min(1, (now - shown) * 0.0012);
  shown = now;
  // Wellenform-Ring des Sinks in den gemeinsamen Puffer (Anzeige liest ihn direkt).
  audioEngine.readWaveform();
  const p = held;
  held = 0;
  const level = Math.max(0, Math.min(1, (20 * Math.log10(Math.max(p, 1e-5)) + 48) / 48));
  const peak = Math.max(level, current.peak - fall);
  if (level === current.level && peak === current.peak && p === current.raw) return;
  current = { level, peak, raw: Math.min(1, p) };
  listeners.forEach((l) => l());
}

/** Meldet jedes neue Pegelbild; gelesen wird mit `readMainLevel`. Ohne Zuhörer läuft keine Abfrage. */
export function onMainLevel(l: () => void): () => void {
  listeners.add(l);
  if (!raf) raf = window.requestAnimationFrame(tick);
  return () => {
    listeners.delete(l);
    if (listeners.size === 0) {
      window.cancelAnimationFrame(raf);
      raf = 0;
      current = SILENT;
      shown = -Infinity;
      held = 0;
    }
  };
}

/** Letztes Pegelbild (liest nur, startet nichts). */
export function readMainLevel(): MainLevel {
  return current;
}
