/**
 * audioMONASTRY · Capture – Eingabe-Ringpuffer (IDEA-2026-10-07-A)
 * ================================================================
 * Hält die zuletzt gespielten Eingaben (Pad-Trigger, Instrument-Noten) bereit,
 * damit „Capture“ nachträglich ein Sequencer-Pattern vorschlagen kann.
 *
 * - Feste Kapazität (Standard 4096) mit VORALLOKIERTEN Slots: `record()` legt
 *   nichts neu an, sondern überschreibt die Felder des ältesten Slots. Damit ist
 *   der Aufruf aus Hot-Paths (Pad-Trigger, MIDI-Noten) GC-frei.
 * - Zeiten sind AudioContext-Sekunden (`ctx.currentTime`), also dieselbe Uhr wie
 *   der Audio-Abgriff.
 * - `snapshot()` (nur beim Capture-Klick) kopiert die Events der letzten
 *   `bars` Takte (4/4) chronologisch heraus; Allokation ist dort erlaubt.
 *
 * IDEA-2026-10-07-A-F1: drumsamplerMONK-Eingaben (Pads und Steps über
 * `audioEngine.triggerDrumSound`) landen als `drum-pad`/`drum-step` mit Kit und
 * Sound im selben Ring (`recordDrum`, ebenfalls ohne Allokation: die Strings
 * sind die übergebenen Referenzen).
 *
 * Reine Klasse, keine Plattform-APIs.
 */
import type { TrackType } from '../../types';
import { barSecondsAt } from '../audio/live/meter';

export type CaptureEventKind = 'trigger' | 'note-on' | 'drum-pad' | 'drum-step';

/** drumsamplerMONK-Eingabe (Pad-Schlag oder vom Step-Sequencer gespielter Step)? */
export function isDrumCaptureKind(kind: CaptureEventKind): kind is 'drum-pad' | 'drum-step' {
  return kind === 'drum-pad' || kind === 'drum-step';
}

export interface CaptureEvent {
  /** AudioContext-Zeit in Sekunden. */
  time: number;
  kind: CaptureEventKind;
  track: TrackType;
  /** MIDI-Notennummer; `-1` bei Pad-Triggern ohne Tonhöhe. */
  note: number;
  /** Anschlagstärke normiert auf 0..1. */
  velocity: number;
  /** Drum-Kit (nur `drum-*`; im Ring sonst ''). */
  kitId?: string;
  /** Drum-Sound im Kit (nur `drum-*`; im Ring sonst ''). */
  soundId?: string;
}

const CAPTURE_LOG_CAPACITY = 4096;
/** Standard-Fenster für den Pattern-Vorschlag. */
export const CAPTURE_BARS = 16;
/** Kein Ton (Pad-Trigger). */
const CAPTURE_NO_NOTE = -1;

/** Taktlänge in Sekunden in der Projekt-Taktart (ohne Angabe 4/4; TODO 2.6 I3). */
export function barSeconds(bpm: number, timeSignature?: unknown): number {
  return barSecondsAt(bpm, timeSignature);
}

/** Frequenz (Hz) → nächste MIDI-Note (A4 = 440 Hz = 69). Ohne Allokation. */
export function freqToMidi(freq: number): number {
  if (!Number.isFinite(freq) || freq <= 0) return CAPTURE_NO_NOTE;
  return Math.round(69 + 12 * Math.log2(freq / 440));
}

/**
 * IDEA-2026-10-07-A-F1 (Mehrgeräte): wird nach jedem `record`/`recordDrum` mit
 * dem frisch beschriebenen Slot aufgerufen (Referenz, nicht behalten – der Slot
 * wird später überschrieben). Der Capture-Relay kopiert daraus in seinen
 * eigenen vorallokierten Ausgangsring. Main-Thread, keine Allokation.
 */
export type CaptureRecordListener = (slot: Readonly<Required<CaptureEvent>>) => void;

export class EventCaptureLog {
  private readonly slots: Required<CaptureEvent>[];
  private head = 0; // nächster Schreibplatz
  private count = 0;
  private listener: CaptureRecordListener | null = null;

  constructor(readonly capacity = CAPTURE_LOG_CAPACITY) {
    const cap = Math.max(1, Math.floor(capacity));
    this.slots = new Array<Required<CaptureEvent>>(cap);
    for (let i = 0; i < cap; i++) {
      this.slots[i] = { time: 0, kind: 'trigger', track: 'channel1', note: CAPTURE_NO_NOTE, velocity: 0, kitId: '', soundId: '' };
    }
  }

  /** Anzahl der aktuell gehaltenen Events (≤ Kapazität). */
  get size(): number {
    return this.count;
  }

  /** Mehrgeräte-Relay: Listener setzen (null = aus). */
  setRecordListener(listener: CaptureRecordListener | null): void {
    this.listener = listener;
  }

  /** Schreibt ein Event; bei voller Kapazität wird das älteste überschrieben. */
  record(time: number, kind: CaptureEventKind, track: TrackType, note: number, velocity: number): void {
    const slot = this.write(time, kind, track, note, velocity);
    if (slot && this.listener) this.listener(slot);
  }

  private write(time: number, kind: CaptureEventKind, track: TrackType, note: number, velocity: number): Required<CaptureEvent> | null {
    if (!Number.isFinite(time)) return null;
    const slot = this.slots[this.head];
    slot.time = time;
    slot.kind = kind;
    slot.track = track;
    slot.note = Number.isFinite(note) ? note : CAPTURE_NO_NOTE;
    slot.velocity = Number.isFinite(velocity) ? (velocity < 0 ? 0 : velocity > 1 ? 1 : velocity) : 0;
    slot.kitId = '';
    slot.soundId = '';
    this.head = (this.head + 1) % this.slots.length;
    if (this.count < this.slots.length) this.count++;
    return slot;
  }

  /**
   * IDEA-2026-10-07-A-F1: drumsamplerMONK-Eingabe (Pad oder Step) mit Kit und
   * Sound. `track` ist der Audio-Kanal des Drum-Plugins (nur informativ).
   */
  recordDrum(time: number, kind: 'drum-pad' | 'drum-step', track: TrackType, kitId: string, soundId: string, velocity: number): void {
    if (!Number.isFinite(time) || !kitId || !soundId) return;
    const slot = this.write(time, kind, track, CAPTURE_NO_NOTE, velocity);
    if (!slot) return;
    slot.kitId = kitId;
    slot.soundId = soundId;
    if (this.listener) this.listener(slot);
  }

  /** Note-On aus einer Frequenz (Instrument-Bridges arbeiten mit Hz). */
  recordNoteFreq(time: number, track: TrackType, freq: number, velocity: number): void {
    this.record(time, 'note-on', track, freqToMidi(freq), velocity);
  }

  /** Leert den Puffer (Slots bleiben vorallokiert). */
  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  /**
   * Events der letzten `bars` Takte bis `nowSec` (einschließlich), chronologisch.
   * Liefert Kopien – der Aufrufer darf sie behalten.
   */
  snapshot(nowSec: number, bpm: number, bars = CAPTURE_BARS, timeSignature?: unknown): CaptureEvent[] {
    const from = nowSec - barSeconds(bpm, timeSignature) * Math.max(1, bars);
    const out: CaptureEvent[] = [];
    const cap = this.slots.length;
    const oldest = (this.head - this.count + cap) % cap;
    for (let i = 0; i < this.count; i++) {
      const e = this.slots[(oldest + i) % cap];
      if (e.time >= from && e.time <= nowSec) out.push({ ...e });
    }
    // Aufzeichnungsreihenfolge ist fast immer chronologisch; stabil nachsortieren.
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  /** Events im Zeitfenster [fromSec, toSec] chronologisch (Kopie; Allokation nur hier, nicht im Hot-Path). */
  eventsBetween(fromSec: number, toSec: number): CaptureEvent[] {
    const out: CaptureEvent[] = [];
    const cap = this.slots.length;
    const oldest = (this.head - this.count + cap) % cap;
    for (let i = 0; i < this.count; i++) {
      const e = this.slots[(oldest + i) % cap];
      if (e.time >= fromSec && e.time <= toSec) out.push({ ...e });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }
}
