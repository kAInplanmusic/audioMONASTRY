/**
 * audioMONASTRY · Gemeinsame Transport-Phase (TODO 2.6 I1/I2)
 * ===========================================================
 * Der Transport läuft nur beim mixerMONK-Halter. Er veröffentlicht seine Phase
 * im vorhandenen Session-Plugin-Stand (`mixer`, Bereich `clock`; nur der Halter
 * darf schreiben) als Anker in Serverzeit. Alle anderen Geräte folgen nur
 * lesend: Position = Anker + (Serverzeit − Ankerzeit) / Step-Dauer, Serverzeit
 * aus der vorhandenen Clock-Offset-Schätzung (`masterClock.getServerOffsetMs`).
 * Kein neues Netzwerkprotokoll, kein zweiter Transport: der Folger-Sink löst
 * keine Pattern aus, er treibt nur Metronom und Count-in im lokalen Monitor.
 */

import { secondsToSixteenth, sixteenthToSeconds, tempoSegments, type TempoChange } from './meter';

export interface SharedClockState {
  playing: boolean;
  bpm: number;
  /** Serverzeit (ms), zu der `anchorStep` hörbar ist. */
  anchorServerMs: number;
  /** Absolute 16tel-Position am Anker. */
  anchorStep: number;
  stepCount: 16 | 32;
  epoch: number;
}

export const SHARED_CLOCK_SECTION = 'clock';

export function msPerStep(bpm: number): number {
  const b = Math.min(300, Math.max(30, Number.isFinite(bpm) ? bpm : 120));
  return 60000 / b / 4;
}

/** TODO 2.6 I4: Tempo-Map der Session (leer/fehlend = konstantes Tempo). */
export interface SharedClockMeter {
  tempoMap?: readonly TempoChange[] | null;
  timeSignature?: unknown;
}

/**
 * Absolute 16tel-Position zur Serverzeit `serverNowMs` (extrapoliert). Mit
 * Tempo-Map wird über die Segmente integriert (Takt 1 = Step 0, Segment 0 =
 * `state.bpm`); ohne Map exakt die bisherige lineare Formel.
 */
export function sharedClockPosition(state: SharedClockState, serverNowMs: number, meter?: SharedClockMeter): number {
  if (!state.playing) return state.anchorStep;
  if (meter?.tempoMap && meter.tempoMap.length > 0) {
    const segs = tempoSegments(meter.tempoMap, state.bpm, meter.timeSignature);
    if (segs.length > 1) {
      return secondsToSixteenth(sixteenthToSeconds(state.anchorStep, segs) + (serverNowMs - state.anchorServerMs) / 1000, segs);
    }
  }
  return state.anchorStep + (serverNowMs - state.anchorServerMs) / msPerStep(state.bpm);
}

/** Serverzeit aus lokaler Zeit und Offset (Serverzeit − performance.now()). */
export function localToServerMs(perfNowMs: number, serverOffsetMs: number): number {
  return perfNowMs + (Number.isFinite(serverOffsetMs) ? serverOffsetMs : 0);
}

/** Validierung des Session-Stands; ungültig → null. */
export function parseSharedClock(raw: unknown): SharedClockState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.playing !== 'boolean') return null;
  const nums = [r.bpm, r.anchorServerMs, r.anchorStep];
  if (!nums.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return {
    playing: r.playing,
    bpm: Math.min(300, Math.max(30, r.bpm as number)),
    anchorServerMs: r.anchorServerMs as number,
    anchorStep: r.anchorStep as number,
    stepCount: r.stepCount === 32 ? 32 : 16,
    epoch: typeof r.epoch === 'number' && Number.isFinite(r.epoch) ? r.epoch : 0,
  };
}

/** Halter: neuer Anker (Start bzw. BPM-Wechsel ohne Phasensprung). */
export function reanchorSharedClock(
  prev: SharedClockState | null,
  next: { playing: boolean; bpm: number; stepCount: 16 | 32; serverNowMs: number; epoch: number; restart?: boolean },
  meter?: SharedClockMeter,
): SharedClockState {
  const keep = prev && prev.playing && next.playing && !next.restart;
  return {
    playing: next.playing,
    bpm: next.bpm,
    anchorServerMs: next.serverNowMs,
    anchorStep: keep ? sharedClockPosition(prev, next.serverNowMs, meter) : 0,
    stepCount: next.stepCount,
    epoch: next.epoch,
  };
}

/**
 * Folger-Meldung an den Sink: Position am aktuellen Kontext-Frame.
 * `clickDelayMs` (nur Folger): Main-Ausspielverzögerung dieses Geräts – die
 * Phase wird um diesen Betrag zurückgenommen, der Klick kommt damit
 * entsprechend später, zeitgleich mit dem hörbaren Main.
 */
export function buildFollowMessage(
  state: SharedClockState,
  perfNowMs: number,
  serverOffsetMs: number,
  contextFrame: number,
  clickDelayMs = 0,
  meter?: SharedClockMeter,
): { type: 'follow-transport'; playing: boolean; bpm: number; stepCount: 16 | 32; followPosition: number; sourcePosition: number; followFrame: number; transportEpoch: number } {
  return {
    type: 'follow-transport',
    playing: state.playing,
    bpm: state.bpm,
    stepCount: state.stepCount,
    followPosition: sharedClockPosition(state, localToServerMs(perfNowMs, serverOffsetMs) - (Number.isFinite(clickDelayMs) ? Math.max(0, clickDelayMs) : 0), meter),
    // Muster eigener Quellen: ohne Klick-Angleich (das Backend ordnet sie nach Serverzeit ein).
    sourcePosition: sharedClockPosition(state, localToServerMs(perfNowMs, serverOffsetMs), meter),
    followFrame: Math.round(contextFrame),
    transportEpoch: state.epoch,
  };
}
