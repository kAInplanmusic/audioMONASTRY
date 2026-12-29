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
 * TODO J3/J5: Note-Off, CC und Pitchbend liegen in einem ZWEITEN, ebenso
 * vorallokierten Ring gleicher Kapazität (`recordNoteOff`/`recordCc`/
 * `recordPitchBend`, `expressionBetween`). Der Hauptring, `snapshot`,
 * `eventsBetween` und der Relay-Listener sehen davon nichts – Quantisierung,
 * Aktiv-Erkennung und Mehrgeräte-Relay bleiben unverändert, und ein dichter
 * CC-Strom kann keine Note-Ons aus dem Hauptring verdrängen.
 *
 * Reine Klasse, keine Plattform-APIs.
 */
import type { TrackType } from '../../types';
import { barSecondsAt } from '../audio/live/meter';
import { DRUM_PATTERN_ROLES } from '../audio/V2StudioGraph';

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

/** TODO J3/J5: Ereignisse des Ausdrucks-Rings (nicht im Hauptring). */
export type CaptureExpressionKind = 'note-off' | 'cc' | 'pitchbend';

export interface CaptureExpressionEvent {
  /** AudioContext-Zeit in Sekunden. */
  time: number;
  kind: CaptureExpressionKind;
  track: TrackType;
  /**
   * `note-off`: MIDI-Note (`-1` = alle gehaltenen Noten der Spur, z. B.
   * monophoner Synth ohne Notenidentität); `cc`: Controller-Nummer 0..127;
   * `pitchbend`: immer `-1`.
   */
  note: number;
  /** `cc`: 0..127; `pitchbend`: 0..16383 (8192 = Mitte); `note-off`: 0. */
  value: number;
}

/** TODO J5: vom Sequencer-Muster gespielter Step (eigener Ring, nur SMF-Export). */
export interface CaptureSequenceEvent {
  /** AudioContext-Zeit in Sekunden. */
  time: number;
  kind: 'sequence';
  track: TrackType;
  /** MIDI-Note; `-1` = Sample ohne Tonhöhe. */
  note: number;
  velocity: number;
  /** Schlagzeugstimme (GM-Note, Kanal 10). */
  drum: boolean;
  /** Kanal, auf dem der Step klingt, falls nicht `track` (Stimmen des Schlagzeug-Musters). */
  output?: TrackType;
}

/** Alles, was der SMF-Export aus dem Log lesen kann. */
export type CaptureMidiEvent = CaptureEvent | CaptureExpressionEvent | CaptureSequenceEvent;

/** GM-Noten der Schlagzeugstimmen: Bassdrum, geschlossene Hi-Hat, Handclap. */
const GM_DRUM: Readonly<Record<string, number>> = { kick: 36, hat: 42, clap: 39 };
/** Anschlag der Muster-Steps im Worklet (`DEFAULT_STEP_VELOCITY`). */
const SEQUENCE_VELOCITY = 0.8;
const SEQUENCE_CHANNELS = 8;

/**
 * TODO J5: Klangquelle eines Muster-Kanals → Notencode: `-1` = Sample ohne
 * Tonhöhe, < -1 = GM-Schlagzeugnote (negiert), sonst MIDI-Note der Stimme.
 */
export function sequenceNoteCode(source: { freq: number; voice?: string } | null): number {
  if (!source) return CAPTURE_NO_NOTE;
  const drum = source.voice ? GM_DRUM[source.voice] : undefined;
  return drum === undefined ? freqToMidi(source.freq) : -drum;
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
  private readonly expr: CaptureExpressionEvent[];
  private exprHead = 0;
  private exprCount = 0;
  /** TODO J5: ein Slot je Step mit allen ausgelösten Kanälen (vorallokiert). */
  private readonly seq: { time: number; latency: number; mask: number; notes: Int16Array }[];
  private seqHead = 0;
  private seqCount = 0;

  constructor(readonly capacity = CAPTURE_LOG_CAPACITY) {
    const cap = Math.max(1, Math.floor(capacity));
    this.slots = new Array<Required<CaptureEvent>>(cap);
    for (let i = 0; i < cap; i++) {
      this.slots[i] = { time: 0, kind: 'trigger', track: 'channel1', note: CAPTURE_NO_NOTE, velocity: 0, kitId: '', soundId: '' };
    }
    this.expr = new Array<CaptureExpressionEvent>(cap);
    for (let i = 0; i < cap; i++) this.expr[i] = { time: 0, kind: 'note-off', track: 'channel1', note: CAPTURE_NO_NOTE, value: 0 };
    this.seq = Array.from({ length: cap }, () => ({ time: 0, latency: 0, mask: 0, notes: new Int16Array(SEQUENCE_CHANNELS) }));
  }

  /**
   * TODO J5: gespielter Sequencer-Step (Meldung des Audio-Threads). `time` =
   * hörbare Zeit am Main, `latency` = darin enthaltene Main-Latenz, `mask` =
   * ausgelöste Kanäle (Bit 0 = channel1), `noteOf` = Notencode je Kanal.
   * Berührt Hauptring, Quantisierung und Relay nicht; keine Allokation.
   */
  recordSequence(time: number, latency: number, mask: number, noteOf: (index: number) => number): void {
    if (!Number.isFinite(time) || !mask) return;
    const slot = this.seq[this.seqHead];
    slot.time = time;
    slot.latency = Number.isFinite(latency) ? latency : 0;
    slot.mask = mask;
    for (let c = 0; c < SEQUENCE_CHANNELS; c++) if (mask & (1 << c)) slot.notes[c] = noteOf(c);
    this.seqHead = (this.seqHead + 1) % this.seq.length;
    if (this.seqCount < this.seq.length) this.seqCount++;
  }

  /** Sequencer-Steps im Fenster; `stems` = Zeit vor der Main-Latenz (Kopie; Allokation nur hier). */
  sequenceBetween(fromSec: number, toSec: number, stems = false): CaptureSequenceEvent[] {
    const out: CaptureSequenceEvent[] = [];
    const cap = this.seq.length;
    const oldest = (this.seqHead - this.seqCount + cap) % cap;
    for (let i = 0; i < this.seqCount; i++) {
      const s = this.seq[(oldest + i) % cap];
      const time = stems ? s.time - s.latency : s.time;
      if (!(time >= fromSec && time <= toSec)) continue;
      for (let c = 0; c < SEQUENCE_CHANNELS; c++) {
        if (!(s.mask & (1 << c))) continue;
        const code = s.notes[c];
        const track = `channel${c + 1}` as TrackType;
        const output = code !== CAPTURE_NO_NOTE && DRUM_PATTERN_ROLES.has(track) ? { output: 'channel3' as const } : {};
        out.push({ ...output, time, kind: 'sequence', track, note: code < -1 ? -code : code, velocity: SEQUENCE_VELOCITY, drum: code < 0 });
      }
    }
    return out;
  }

  /** Anzahl der gehaltenen Note-Off/CC/Pitchbend-Ereignisse (≤ Kapazität). */
  get expressionSize(): number {
    return this.exprCount;
  }

  private writeExpr(time: number, kind: CaptureExpressionKind, track: TrackType, note: number, value: number): void {
    if (!Number.isFinite(time)) return;
    const slot = this.expr[this.exprHead];
    slot.time = time;
    slot.kind = kind;
    slot.track = track;
    slot.note = note;
    slot.value = value;
    this.exprHead = (this.exprHead + 1) % this.expr.length;
    if (this.exprCount < this.expr.length) this.exprCount++;
  }

  /** Note-Off (echte Notenlänge). `note < 0` = alle gehaltenen Noten der Spur. */
  recordNoteOff(time: number, track: TrackType, note: number): void {
    const n = Number.isFinite(note) && note >= 0 ? Math.min(127, Math.round(note)) : CAPTURE_NO_NOTE;
    this.writeExpr(time, 'note-off', track, n, 0);
  }

  /** Note-Off aus einer Frequenz (Instrument-Bridges arbeiten mit Hz). */
  recordNoteOffFreq(time: number, track: TrackType, freq: number): void {
    this.recordNoteOff(time, track, freqToMidi(freq));
  }

  /** Control Change: Controller 0..127, Wert 0..127. */
  recordCc(time: number, track: TrackType, controller: number, value: number): void {
    if (!Number.isFinite(controller) || controller < 0 || controller > 127 || !Number.isFinite(value)) return;
    this.writeExpr(time, 'cc', track, Math.round(controller), Math.max(0, Math.min(127, Math.round(value))));
  }

  /** Pitchbend 14 Bit: 0..16383, 8192 = Mitte. */
  recordPitchBend(time: number, track: TrackType, value14: number): void {
    if (!Number.isFinite(value14)) return;
    this.writeExpr(time, 'pitchbend', track, CAPTURE_NO_NOTE, Math.max(0, Math.min(16383, Math.round(value14))));
  }

  /** Note-Off/CC/Pitchbend im Fenster [fromSec, toSec] chronologisch (Kopie; Allokation nur hier). */
  expressionBetween(fromSec: number, toSec: number): CaptureExpressionEvent[] {
    const out: CaptureExpressionEvent[] = [];
    const cap = this.expr.length;
    const oldest = (this.exprHead - this.exprCount + cap) % cap;
    for (let i = 0; i < this.exprCount; i++) {
      const e = this.expr[(oldest + i) % cap];
      if (e.time >= fromSec && e.time <= toSec) out.push({ ...e });
    }
    out.sort((a, b) => a.time - b.time);
    return out;
  }

  /** Hauptring, Ausdrucks-Ring und Sequencer-Steps im Fenster, chronologisch (nur für SMF-Export). */
  midiEventsBetween(fromSec: number, toSec: number, stems = false): CaptureMidiEvent[] {
    const out: CaptureMidiEvent[] = [...this.eventsBetween(fromSec, toSec), ...this.expressionBetween(fromSec, toSec), ...this.sequenceBetween(fromSec, toSec, stems)];
    out.sort((a, b) => a.time - b.time);
    // Pitchbend-Bereich (RPN 0), der vor dem Fenster gestellt wurde, an den Anfang.
    for (const track of new Set(out.filter((e) => e.kind === 'pitchbend').map((e) => e.track))) {
      const range = this.bendRangeBefore(track, fromSec);
      if (!range) continue;
      const cc = (note: number, value: number): CaptureExpressionEvent => ({ time: fromSec, kind: 'cc', track, note, value });
      out.unshift(cc(101, 0), cc(100, 0), cc(6, range[0]), cc(38, range[1]), cc(101, 127), cc(100, 127));
    }
    return out;
  }

  /** Letzter RPN-0-Wert [Halbtöne, Cent] der Spur vor `sec` (null = nie gestellt bzw. nicht mehr im Ring). */
  private bendRangeBefore(track: TrackType, sec: number): [number, number] | null {
    let msb = 127;
    let lsb = 127;
    let range: [number, number] | null = null;
    const cap = this.expr.length;
    const oldest = (this.exprHead - this.exprCount + cap) % cap;
    for (let i = 0; i < this.exprCount; i++) {
      const e = this.expr[(oldest + i) % cap];
      if (e.kind !== 'cc' || e.track !== track || e.time >= sec) continue;
      if (e.note === 101) msb = e.value;
      else if (e.note === 100) lsb = e.value;
      else if (e.note === 99 || e.note === 98) msb = lsb = 127;
      else if (msb === 0 && lsb === 0 && e.note === 6) range = [e.value, 0];
      else if (msb === 0 && lsb === 0 && e.note === 38 && range) range = [range[0], e.value];
    }
    return range;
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
    this.exprHead = 0;
    this.exprCount = 0;
    this.seqHead = 0;
    this.seqCount = 0;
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
