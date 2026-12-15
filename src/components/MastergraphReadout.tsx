/**
 * UI2-P1-002 · Mastergraph = reine Ansicht
 * Zeit, Takt.Schlag und Lautheit des Main-Ausgangs. Keine Bedienelemente:
 * Ton auf Main startet nur ▶ im mixerMONK. Abgefragt wird im UI-Takt, nie im
 * Audio-Thread; die Werte kommen aus der Engine, nicht aus lokalem UI-State.
 */
import { positionAtSeconds, tempoSegments, type TempoChange } from '../core/audio/live/meter';
import type { TimeSignature } from '../core/audio/live/V2Metronome';

export interface TransportReadout {
  /** mm:ss */
  time: string;
  /** Takt.Schlag, 1-basiert (Taktart des Projekts; x/8 zählt Achtel). */
  position: string;
}

export function transportReadout(seconds: number, bpm: number, beatsPerBar = 4, beatUnit: 4 | 8 = 4): TransportReadout {
  const sec = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tempo = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  // BPM zählt Viertel; bei x/8 ist der Schlag die Achtel.
  const beats = Math.floor(((sec * tempo) / 60) * (beatUnit / 4) + 1e-9);
  const bar = Math.floor(beats / beatsPerBar) + 1;
  const beat = (beats % beatsPerBar) + 1;
  const whole = Math.floor(sec);
  const mm = String(Math.floor(whole / 60)).padStart(2, '0');
  const ss = String(whole % 60).padStart(2, '0');
  return { time: `${mm}:${ss}`, position: `${bar}.${beat}` };
}

/** LUFS-Anzeige: unter -70 (Stille/kein Messwert) als „—". */
export function lufsLabel(value: number): string {
  return Number.isFinite(value) && value > -70 && value !== 0 ? value.toFixed(1) : '—';
}


/**
 * TODO 2.6 I4: Anzeige über die Tempo-Map (Takt/Schlag, gültiges Tempo und
 * Taktart an der Position). Ohne Wechsel identisch mit `transportReadout`.
 */
export function tempoMapReadout(seconds: number, bpm: number, timeSig: unknown, map: readonly TempoChange[]): TransportReadout & { bpm: number; timeSig: TimeSignature } {
  const base = transportReadout(seconds, bpm);
  const segs = tempoSegments(map, Number.isFinite(bpm) && bpm > 0 ? bpm : 120, timeSig);
  const p = positionAtSeconds(Number.isFinite(seconds) && seconds > 0 ? seconds : 0, segs);
  return { time: base.time, position: `${p.bar}.${p.beat}`, bpm: p.bpm, timeSig: p.timeSig };
}
