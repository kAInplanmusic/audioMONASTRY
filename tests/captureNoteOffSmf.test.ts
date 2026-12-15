// @vitest-environment node
/**
 * TODO J3/J5 · Capture-Log mit Note-Off/CC/Pitchbend und SMF mit echten Notenlängen.
 */
import { describe, expect, it } from 'vitest';
import { EventCaptureLog } from '../src/core/capture/eventCaptureLog';
import { buildSmf, type SmfNoteEvent } from '../src/utils/smfWriter';
import { smfNoteCount, stemMidiEvents } from '../src/core/capture/stemExport';
import { buildRetroMidi } from '../src/core/capture/retroMidi';
import { quantizeCapture } from '../src/core/capture/quantizeCapture';

/** Rohbytes der Ereignisse von Spur `index` (ohne Namens-Meta und End-of-Track). */
function trackEvents(smf: Uint8Array, index: number, name: string): number[] {
  let p = 14;
  for (let i = 0; i <= index; i++) {
    const len = (smf[p + 4] << 24) | (smf[p + 5] << 16) | (smf[p + 6] << 8) | smf[p + 7];
    if (i === index) {
      const body = Array.from(smf.slice(p + 8, p + 8 + len));
      expect(body.slice(0, 4 + name.length)).toEqual([0, 0xff, 3, name.length, ...[...name].map((c) => c.charCodeAt(0))]);
      expect(body.slice(-4)).toEqual([0, 0xff, 0x2f, 0]);
      return body.slice(4 + name.length, -4);
    }
    p += 8 + len;
  }
  return [];
}

// 120 BPM, PPQ 480 → 960 Ticks/s; 0,5 s = 480 = VLQ [0x83, 0x60]; Sechzehntel 120.
const ev = (e: Partial<SmfNoteEvent> & { time: number }): SmfNoteEvent => ({ track: 'channel5', note: 60, velocity: 1, ...e });

describe('EventCaptureLog · Ausdrucks-Ring', () => {
  it('hält Note-Off/CC/Pitchbend getrennt; Hauptring, snapshot und Listener unverändert', () => {
    const log = new EventCaptureLog(8);
    const seen: string[] = [];
    log.setRecordListener((s) => seen.push(s.kind));
    log.record(1, 'note-on', 'channel5', 60, 1);
    log.recordNoteOff(1.5, 'channel5', 60);
    log.recordCc(1.2, 'channel5', 74, 200);
    log.recordPitchBend(1.3, 'channel5', 99999);
    expect(log.size).toBe(1);
    expect(log.expressionSize).toBe(3);
    expect(seen).toEqual(['note-on']);
    expect(log.snapshot(2, 120, 16).map((e) => e.kind)).toEqual(['note-on']);
    expect(log.eventsBetween(0, 2).map((e) => e.kind)).toEqual(['note-on']);
    expect(log.expressionBetween(0, 2)).toEqual([
      { time: 1.2, kind: 'cc', track: 'channel5', note: 74, value: 127 },
      { time: 1.3, kind: 'pitchbend', track: 'channel5', note: -1, value: 16383 },
      { time: 1.5, kind: 'note-off', track: 'channel5', note: 60, value: 0 },
    ]);
    expect(log.midiEventsBetween(0, 2).map((e) => e.kind)).toEqual(['note-on', 'cc', 'pitchbend', 'note-off']);
    // Quantisierung sieht nur die Note-Ons.
    const q = quantizeCapture(log.snapshot(2, 120, 16), 120);
    expect(q.notes).toHaveLength(1);
  });

  it('Ausdrucks-Ring hat dieselbe feste Kapazität und verdrängt keine Note-Ons', () => {
    const log = new EventCaptureLog(4);
    log.record(0, 'note-on', 'channel5', 60, 1);
    for (let i = 0; i < 10; i++) log.recordCc(i * 0.01, 'channel5', 1, i);
    expect(log.expressionSize).toBe(4);
    expect(log.size).toBe(1);
    expect(log.expressionBetween(0, 1).map((e) => e.value)).toEqual([6, 7, 8, 9]);
    log.clear();
    expect(log.expressionSize).toBe(0);
  });

  it('verwirft ungültige Werte', () => {
    const log = new EventCaptureLog(4);
    log.recordCc(NaN, 'channel5', 1, 1);
    log.recordCc(0, 'channel5', 128, 1);
    log.recordPitchBend(0, 'channel5', NaN);
    expect(log.expressionSize).toBe(0);
    log.recordNoteOffFreq(0, 'channel8', 440);
    expect(log.expressionBetween(0, 0)[0].note).toBe(69);
  });
});

describe('buildSmf · Notenlänge, CC, Pitchbend', () => {
  it('schreibt das echte Note-Off', () => {
    const smf = buildSmf({ bpm: 120, events: [ev({ time: 0 }), ev({ time: 0.5, type: 'note-off' })] });
    expect(trackEvents(smf, 1, 'channel5')).toEqual([0, 0x90, 60, 127, 0x83, 0x60, 0x80, 60, 0]);
  });

  it('Fallback Sechzehntel, wenn die Spur kein Note-Off enthält (bytegleich wie bisher)', () => {
    const smf = buildSmf({ bpm: 120, endTime: 4, events: [ev({ time: 0 })] });
    expect(trackEvents(smf, 1, 'channel5')).toEqual([0, 0x90, 60, 127, 120, 0x80, 60, 0]);
    expect(smf).toEqual(buildSmf({ bpm: 120, events: [ev({ time: 0 })] }));
  });

  it('schließt am Fensterende hängende Noten', () => {
    const smf = buildSmf({ bpm: 120, endTime: 1, events: [
      ev({ time: 0, note: 60 }), ev({ time: 0, note: 64 }), ev({ time: 0.5, note: 60, type: 'note-off' }),
    ] });
    expect(trackEvents(smf, 1, 'channel5')).toEqual([
      0, 0x90, 60, 127, 0, 0x90, 64, 127,
      0x83, 0x60, 0x80, 60, 0,
      0x83, 0x60, 0x80, 64, 0, // Tick 960 = Fensterende
    ]);
  });

  it('Note-Off ohne Note löst alle gehaltenen Noten', () => {
    const smf = buildSmf({ bpm: 120, events: [
      ev({ time: 0, note: 60 }), ev({ time: 0, note: 67 }), ev({ time: 0.5, note: -1, type: 'note-off' }),
    ] });
    expect(trackEvents(smf, 1, 'channel5')).toEqual([
      0, 0x90, 60, 127, 0, 0x90, 67, 127, 0x83, 0x60, 0x80, 60, 0, 0, 0x80, 67, 0,
    ]);
  });

  it('schreibt CC (0xB0) und Pitchbend (0xE0, LSB zuerst)', () => {
    const smf = buildSmf({ bpm: 120, events: [
      ev({ time: 0, type: 'cc', note: 74, value: 100 }),
      ev({ time: 0.5, type: 'pitchbend', note: -1, value: 12000 }),
    ] });
    // 12000 = 0x2EE0 → LSB 0x60, MSB 0x5D
    expect(trackEvents(smf, 1, 'channel5')).toEqual([0, 0xb0, 74, 100, 0x83, 0x60, 0xe0, 0x60, 0x5d]);
  });

  it('Drums bleiben Sechzehntel auf Kanal 10, auch mit Note-Offs in der Spur', () => {
    const smf = buildSmf({ bpm: 120, events: [
      ev({ time: 0, note: -1, drum: true }), ev({ time: 0.5, note: 60, type: 'note-off' }),
    ] });
    expect(trackEvents(smf, 1, 'channel5')).toEqual([0, 0x99, 36, 127, 120, 0x89, 36, 0]);
  });
});

describe('Capture-Log → SMF (Stem/Retro)', () => {
  it('stemMidiEvents überträgt Ausdrucksereignisse; Notenzahl zählt nur Note-Ons', () => {
    const log = new EventCaptureLog(16);
    log.record(10, 'note-on', 'channel4', 62, 1);
    log.recordCc(10.1, 'channel4', 1, 64);
    log.recordNoteOff(10.25, 'channel4', 62);
    const midi = stemMidiEvents(log.midiEventsBetween(10, 12), 10, 12);
    expect(midi.map((e) => e.type ?? 'note-on')).toEqual(['note-on', 'cc', 'note-off']);
    expect(smfNoteCount(midi)).toBe(1);
  });

  it('Retro-SMF: Note-Off nach Fensterende → Note endet am Fensterende', () => {
    const log = new EventCaptureLog(16);
    log.record(1, 'note-on', 'channel5', 60, 1);
    log.record(1.25, 'note-on', 'channel5', 62, 1);
    log.recordNoteOff(1.5, 'channel5', 62);
    log.recordNoteOff(5, 'channel5', 60); // außerhalb des Fensters
    const window = { startSec: 1, endSec: 2, startBar: null };
    const { smf, notes } = buildRetroMidi({ events: log.midiEventsBetween(1, 2), window, bpm: 120, timeSignature: '4/4' });
    expect(notes).toBe(2);
    expect(trackEvents(smf, 1, 'channel5')).toEqual([
      0, 0x90, 60, 127,
      0x81, 0x70, 0x90, 62, 127, // +240
      0x81, 0x70, 0x80, 62, 0, // Tick 480
      0x83, 0x60, 0x80, 60, 0, // Tick 960 = Fensterende
    ]);
  });
});
