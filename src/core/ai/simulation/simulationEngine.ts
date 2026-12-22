/**
 * Anschluss der KI-Simulation (Modus „AI simulation“, Vast aus).
 *
 * Der Server meldet hier beim Start seine Rechenwege an (server/aiSimulation.ts). Router und Provider
 * kennen nur diese Schnittstelle; Sprachmodell und ffmpeg kommen dadurch nie ins Browser-Bundle.
 * Ohne Anmeldung (Browser, Tests) gilt: nicht verfügbar, keine Ersatzwerte.
 */
import type { Understanding } from './commandUnderstanding';

export interface MeasuredAudio {
  /** null = kein Takt erkennbar. */
  bpm: number | null;
  key: string;
  camelot: string;
  loudnessLufs: number | null;
  peakDbfs: number;
  rms: number;
  /** null = länger als die Messgrenze, Gesamtlänge unbekannt. */
  durationSeconds: number | null;
  /** Anteile am Signal 0..1: unter 150 Hz, dazwischen, über 4 kHz. */
  bands: { low: number; mid: number; high: number };
  transientStrength: number;
  /** So viele Sekunden ab Anfang wurden gemessen (höchstens 180). */
  analyzedSeconds: number;
}

export interface SimulationEngine {
  understand(task: string): Understanding;
  measure(audioBase64: string, signal?: AbortSignal): Promise<MeasuredAudio>;
}

export const SIMULATION_MODEL = 'simulation-semantik-v1';

let engine: SimulationEngine | null = null;
export function registerSimulationEngine(next: SimulationEngine | null): void { engine = next; }
export function simulationEngine(): SimulationEngine | null { return engine; }

/** Rückfrage statt Befehl; die Meldung ist für den Nutzer geschrieben. */
export class SimulationQuestionError extends Error {
  readonly code = 'SIMULATION_QUESTION';
  constructor(question: string) { super(question); this.name = 'SimulationQuestionError'; }
}

/** Beschreibende Merkmale aus Messwerten. Kein Genre, kein Instrument: Das wäre geraten. */
export function describeMeasurement(m: MeasuredAudio): Array<{ label: string; score: number }> {
  const round = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 100) / 100;
  return [
    { label: 'basslastig', score: round(m.bands.low) },
    { label: 'mittenbetont', score: round(m.bands.mid) },
    { label: 'hell', score: round(m.bands.high) },
    { label: 'perkussiv', score: round(m.transientStrength) },
  ].sort((a, b) => b.score - a.score);
}
