/**
 * recordMONK · „Letzte 60 s übernehmen" – Eingaben als SMF (TODO J3)
 * ==================================================================
 * Neben dem Audio-Take die letzten 16 Takte Eingaben (Noten/Pads aus dem
 * vorhandenen `EventCaptureLog`) als Standard-MIDI-Datei. Fensterende = Ende
 * des Audio-Takes (Kontextzeit), Fensteranfang = Anfang des 16. Takts davor
 * auf dem absoluten Transport-Raster (mit Tempo-Map); ohne Transport-Anker
 * 16 Takte konstanter Länge. Reine Funktionen; die Datei geht wie jeder Take
 * in die Bibliothek (Server).
 */
import type { CaptureMidiEvent } from './eventCaptureLog';
import { CAPTURE_BARS } from './eventCaptureLog';
import { smfNoteCount, stemMidiEvents } from './stemExport';
import { buildSmf } from '../../utils/smfWriter';
import {
  barSecondsAt, barStartSeconds, secondsToSixteenth, sixteenthToBarCount, tempoChangesInWindow, tempoSegments,
  timeSignatureTuple, type TempoChange,
} from '../audio/live/meter';

export interface RetroMidiWindow { startSec: number; endSec: number; startBar: number | null }

export function retroMidiWindow(opts: {
  endSec: number;
  bpm: number;
  timeSignature: unknown;
  tempoMap?: readonly TempoChange[] | null;
  transportStartSec?: number | null;
  bars?: number;
}): RetroMidiWindow | null {
  const { endSec, bpm } = opts;
  const bars = Math.max(1, Math.floor(opts.bars ?? CAPTURE_BARS));
  if (!Number.isFinite(endSec) || !Number.isFinite(bpm) || bpm <= 0) return null;
  const t0 = opts.transportStartSec;
  if (typeof t0 === 'number' && Number.isFinite(t0) && endSec > t0) {
    const segs = tempoSegments(opts.tempoMap ?? [], bpm, opts.timeSignature);
    const endBar = sixteenthToBarCount(secondsToSixteenth(endSec - t0, segs) - 1e-9, segs).bar;
    const startBar = Math.max(1, endBar - bars + 1);
    return { startSec: t0 + barStartSeconds(startBar, segs), endSec, startBar };
  }
  return { startSec: Math.max(0, endSec - bars * barSecondsAt(bpm, opts.timeSignature)), endSec, startBar: null };
}

/** SMF der Eingaben im Fenster (Zeit 0 = Fensteranfang); `notes` = Anzahl Note-Ons/Pads. Hängende Noten enden am Fensterende. */
export function buildRetroMidi(opts: {
  events: readonly CaptureMidiEvent[];
  window: RetroMidiWindow;
  bpm: number;
  timeSignature: unknown;
  tempoMap?: readonly TempoChange[] | null;
  transportStartSec?: number | null;
}): { smf: Uint8Array; notes: number } {
  const { window: w, bpm } = opts;
  const midi = stemMidiEvents(opts.events, w.startSec, w.endSec);
  const t0 = opts.transportStartSec;
  const tempoChanges = (opts.tempoMap?.length ?? 0) > 0 && typeof t0 === 'number' && Number.isFinite(t0)
    ? tempoChangesInWindow(tempoSegments(opts.tempoMap ?? [], bpm, opts.timeSignature), t0, w.startSec, w.endSec)
    : null;
  return {
    smf: buildSmf({ bpm, timeSignature: timeSignatureTuple(opts.timeSignature), events: midi, tempoChanges, endTime: w.endSec - w.startSec }),
    notes: smfNoteCount(midi),
  };
}
