/**
 * TODO J3/J5 · MIDI-Ausdruck: Pitchbend-Mapping, Sustain (CC64), CC7/CC11,
 * Weitergabe an Instrument-Pfade und Capture-Log.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ccToGain, MidiExpressionState, pitchBendToSemitones,
} from '../src/core/instrument/midiExpression';
import { ItSynthBank, type InstrumentPitchDef } from '../src/core/instrument/itSynthVoice';
import { SfzVoiceBankCore } from '../src/core/instrument/sfzVoiceBankCore';
import { EventCaptureLog } from '../src/core/capture/eventCaptureLog';

const eng = vi.hoisted(() => ({
  loadInstrument: vi.fn(async () => {}),
  instrumentNote: vi.fn(),
  instrumentRelease: vi.fn(),
  playSynthesisInstrument: vi.fn(),
  instrumentExpression: vi.fn(),
  recordInstrumentCc: vi.fn(),
  recordInstrumentPitchBend: vi.fn(),
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: eng }));

import { InstrumentBackend } from '../src/core/instrument/InstrumentBackend';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('Pitchbend-Mapping', () => {
  it('Mitte 0, Enden ±2 Halbtöne (Standardbereich)', () => {
    expect(pitchBendToSemitones(8192)).toBe(0);
    expect(pitchBendToSemitones(16383)).toBeCloseTo(2, 10);
    expect(pitchBendToSemitones(0)).toBeCloseTo(-2, 10);
    expect(pitchBendToSemitones(12288)).toBeCloseTo(4096 / 8191 * 2, 10);
  });
  it('eigener Bereich, Klemmung und ungültige Werte', () => {
    expect(pitchBendToSemitones(16383, 12)).toBeCloseTo(12, 10);
    expect(pitchBendToSemitones(99999)).toBeCloseTo(2, 10);
    expect(pitchBendToSemitones(Number.NaN)).toBe(0);
  });
});

describe('Pitchbend-Bereich per RPN 0', () => {
  const send = (st: MidiExpressionState, ...ccs: [number, number][]) => ccs.map(([c, v]) => st.controlChange(c, v).expressionChanged);

  it('CC101/100 = 0, CC6 = 12 (ohne CC38): ganze Oktave; laufender Bend folgt sofort', () => {
    const st = new MidiExpressionState();
    st.setPitchBend(16383);
    expect(st.expression().pitchBendSemis).toBeCloseTo(2, 10);
    expect(send(st, [101, 0], [100, 0], [6, 12])).toEqual([false, false, true]);
    expect(st.expression().pitchBendSemis).toBeCloseTo(12, 10);
    expect(send(st, [38, 50])).toEqual([true]);
    expect(st.pitchBendRange).toBeCloseTo(12.5, 10);
  });
  it('Datenwerte ohne RPN 0 (nichts gewählt, abgewählt, RPN 1, NRPN) ändern nichts; Obergrenze 48', () => {
    const st = new MidiExpressionState();
    send(st, [6, 24]);
    send(st, [101, 0], [100, 1], [6, 24]);
    send(st, [101, 0], [100, 0], [101, 127], [100, 127], [6, 24]);
    send(st, [101, 0], [100, 0], [99, 0], [98, 0], [6, 24]);
    expect(st.pitchBendRange).toBe(2);
    send(st, [101, 0], [100, 0], [6, 96]);
    expect(st.pitchBendRange).toBe(48);
  });
  it('Export: vor dem Fenster gestellter Bereich steht am Dateianfang, sonst unverändert', () => {
    const log = new EventCaptureLog(32);
    log.recordCc(1, 'channel5', 101, 0);
    log.recordCc(1, 'channel5', 100, 0);
    log.recordCc(1, 'channel5', 6, 12);
    log.recordPitchBend(5, 'channel5', 16383);
    const ev = log.midiEventsBetween(4, 6);
    expect(ev.map((e) => [e.kind, e.note, 'value' in e ? e.value : null])).toEqual([
      ['cc', 101, 0], ['cc', 100, 0], ['cc', 6, 12], ['cc', 38, 0], ['cc', 101, 127], ['cc', 100, 127], ['pitchbend', -1, 16383],
    ]);
    expect(ev.every((e) => e.time >= 4)).toBe(true);
    expect(log.midiEventsBetween(0, 6)).toHaveLength(4);
    log.recordNoteOff(7, 'channel5', 60);
    expect(log.midiEventsBetween(6.5, 8)).toHaveLength(1);
  });
});

describe('CC7/CC11 → Gain', () => {
  it('(v/127)², Produkt beider Regler', () => {
    expect(ccToGain(127)).toBe(1);
    expect(ccToGain(0)).toBe(0);
    expect(ccToGain(64)).toBeCloseTo((64 / 127) ** 2, 10);
    const st = new MidiExpressionState();
    st.controlChange(7, 127);
    st.controlChange(11, 64);
    expect(st.expression().gain).toBeCloseTo((64 / 127) ** 2, 10);
    st.controlChange(1, 127);
    expect(st.expression().modWheel).toBe(1);
  });
});

describe('Sustain-Logik (CC64)', () => {
  it('hält Note-Off bei gedrücktem Pedal und gibt beim Loslassen frei', () => {
    const st = new MidiExpressionState();
    st.noteOn(60);
    st.controlChange(64, 127);
    expect(st.noteOff(60)).toBe(false);
    st.noteOn(64); // noch gedrückt beim Loslassen → bleibt
    expect(st.controlChange(64, 0).release).toEqual([60]);
    expect(st.noteOff(64)).toBe(true);
  });
  it('erneuter Anschlag einer gehaltenen Note nimmt sie aus der Pedal-Liste', () => {
    const st = new MidiExpressionState();
    st.controlChange(64, 100);
    st.noteOn(60);
    st.noteOff(60);
    st.noteOn(60);
    expect(st.setSustain(false)).toEqual([]);
  });
  it('Wert < 64 ist Pedal hoch', () => {
    const st = new MidiExpressionState();
    st.controlChange(64, 63);
    expect(st.sustain).toBe(false);
  });
});

describe('InstrumentBackend: Dispatch an Engine + Capture', () => {
  beforeEach(() => { for (const f of Object.values(eng)) f.mockClear(); });

  it('Sustain verzögert instrumentRelease bis Pedal hoch', async () => {
    const b = new InstrumentBackend();
    await b.load(102);
    b.noteOn(60, 1);
    b.controlChange(64, 127);
    b.noteOff(60);
    await flush();
    expect(eng.instrumentRelease).not.toHaveBeenCalled();
    b.controlChange(64, 0);
    await flush();
    expect(eng.instrumentRelease).toHaveBeenCalledTimes(1);
    expect(eng.instrumentRelease.mock.calls[0][0]).toBe(60);
    expect(eng.recordInstrumentCc).toHaveBeenCalledWith(64, 127);
    expect(eng.recordInstrumentCc).toHaveBeenCalledWith(64, 0);
  });

  it('Pitchbend/CC1/CC7 gehen als Ausdruck an die Engine und in den Capture-Log', async () => {
    const b = new InstrumentBackend();
    b.pitchBend(16383);
    b.controlChange(1, 127);
    b.controlChange(7, 0);
    b.controlChange(20, 5); // unbekannter CC: nur Capture
    await flush();
    expect(eng.recordInstrumentPitchBend).toHaveBeenCalledWith(16383);
    expect(eng.instrumentExpression).toHaveBeenCalledTimes(3);
    const last = eng.instrumentExpression.mock.calls[2][0];
    expect(last.pitchBendSemis).toBeCloseTo(2, 10);
    expect(last.modWheel).toBe(1);
    expect(last.gain).toBe(0);
    expect(eng.recordInstrumentCc).toHaveBeenCalledWith(20, 5);
  });
});

describe('Capture-Log: CC/Pitchbend im Ausdrucksring', () => {
  it('schreibt CC und Pitchbend chronologisch', () => {
    const log = new EventCaptureLog(8);
    log.recordCc(1.0, 'channel5', 64, 127);
    log.recordPitchBend(1.5, 'channel5', 16383);
    log.recordCc(2.0, 'channel5', 64, 0);
    const ev = log.expressionBetween(0, 3);
    expect(ev.map((e) => [e.kind, e.note, e.value])).toEqual([
      ['cc', 64, 127], ['pitchbend', -1, 16383], ['cc', 64, 0],
    ]);
  });
});

function zeroCrossFreq(buf: Float32Array, sr = 48000): number {
  let c = 0;
  for (let i = 1; i < buf.length; i++) if ((buf[i - 1] <= 0 && buf[i] > 0) || (buf[i - 1] >= 0 && buf[i] < 0)) c++;
  return (c / 2) * (sr / buf.length);
}

describe('itSynth: Pitchbend/Expression im Worklet-Kern', () => {
  const def: InstrumentPitchDef = { id: 1, name: 't', kind: 'synth', osc: 'sine', attack: 0.001, release: 0.05, cutoff: 18000 };

  it('+2 Halbtöne verschieben die Grundfrequenz um 2^(2/12)', () => {
    const bank = new ItSynthBank();
    bank.config(def);
    bank.automate('pitchBend', 2, 0.001);
    bank.noteOn(57, 1); // A3 = 220 Hz
    const out = new Float32Array(9600);
    bank.renderBlock(out.subarray(0, 4800));
    bank.renderBlock(out.subarray(4800));
    const f = zeroCrossFreq(out.subarray(4800), 48000);
    expect(Math.abs(f - 220 * 2 ** (2 / 12))).toBeLessThan(6);
  });

  it('Expression 0 rampt glatt auf Stille (kein Sprung)', () => {
    const bank = new ItSynthBank();
    bank.config(def);
    bank.noteOn(57, 1);
    const warm = new Float32Array(4800);
    bank.renderBlock(warm);
    bank.automate('expression', 0, 0.02);
    const out = new Float32Array(4800);
    bank.renderBlock(out);
    let maxStep = 0;
    for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
    expect(maxStep).toBeLessThan(0.1);
    let tail = 0;
    for (let i = 2400; i < out.length; i++) tail = Math.max(tail, Math.abs(out[i]));
    expect(tail).toBe(0);
  });
});

describe('SFZ-Kern: Pitchbend → Abspielrate, Gain geglättet', () => {
  it('Rate und Gain laufen zum Ziel', () => {
    const bank = new SfzVoiceBankCore(48000);
    bank.setControl(12, 0.5);
    const out = new Float32Array(4800);
    bank.renderBlock(out, out.length);
    expect(bank.controlState.rate).toBeCloseTo(2, 3);
    expect(bank.controlState.gain).toBeCloseTo(0.5, 3);
  });
});
