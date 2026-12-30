/** instruMONK: ein hineingezogenes Sample liegt auf den Tasten (vorher war es nie zu hören). */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const engine = vi.hoisted(() => ({
  loadInstrument: vi.fn(async () => {}), instrumentNote: vi.fn(), instrumentRelease: vi.fn(), playSynthesisInstrument: vi.fn(),
  loadInstrumentSample: vi.fn(async (_url: string): Promise<boolean> => true), sfzNoteOn: vi.fn(), sfzNoteOff: vi.fn(),
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));

import { InstrumentBackend } from '../src/core/instrument/InstrumentBackend';
import { SfzVoiceBank } from '../src/core/instrument/sfzVoice';

beforeEach(() => { vi.clearAllMocks(); engine.loadInstrumentSample.mockImplementation(async () => true); });
const settled = () => new Promise((r) => setTimeout(r, 5));

describe('Sample auf den Tasten', () => {
  it('spielt transponiert und löst genau die gespielte Note, auch nach geänderter Transponierung', async () => {
    const b = new InstrumentBackend();
    await b.load(102);
    expect(await b.loadSample('/a.wav')).toBe(true);
    b.setParam('transpose', 12);
    b.noteOn(60, 1);
    b.noteOn('A3', 1);
    b.setParam('transpose', 0);
    b.noteOff(60);
    b.noteOff('A3');
    await settled();
    expect(engine.sfzNoteOn.mock.calls.map((c) => c[0])).toEqual([72, 69]);
    expect(engine.sfzNoteOff.mock.calls.map((c) => c[0])).toEqual([72, 69]);
    expect(engine.playSynthesisInstrument).not.toHaveBeenCalled();
  });

  it('bei einem Ladefehler spielt das bisherige Instrument weiter', async () => {
    engine.loadInstrumentSample.mockImplementation(async () => { throw new Error('weg'); });
    const b = new InstrumentBackend();
    await b.load(102);
    expect(await b.loadSample('/weg.wav')).toBe(false);
    b.noteOn(60, 1);
    await settled();
    expect(engine.playSynthesisInstrument).toHaveBeenCalledTimes(1);
    expect(engine.sfzNoteOn).not.toHaveBeenCalled();
  });

  it('ein inzwischen gewähltes Instrument gewinnt gegen das noch ladende Sample; Halten endet trotzdem', async () => {
    const b = new InstrumentBackend();
    await b.loadSample('/a.wav');
    b.noteOn(60, 1);
    let done: (ok: boolean) => void = () => {};
    engine.loadInstrumentSample.mockImplementation(() => new Promise((r) => { done = r; }));
    const late = b.loadSample('/b.wav');
    await settled();
    await b.load(102);
    done(true);
    expect(await late).toBe(false);
    b.noteOff(60);
    b.noteOn(62, 1);
    await settled();
    expect(engine.sfzNoteOff).toHaveBeenCalledWith(60);
    expect(engine.playSynthesisInstrument).toHaveBeenCalledTimes(1);
  });
});

describe('Sample-Stimme', () => {
  const SR = 48000;
  const crossings = (note: number, sfz: string): number => {
    const bank = new SfzVoiceBank(SR);
    bank.load(sfz, { s: Float32Array.from({ length: SR }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / SR)) });
    bank.noteOn(note, 127);
    const out = new Float32Array(SR / 4);
    bank.renderBlock(out, out.length);
    return out.reduce((n, v, i) => n + (i > 0 && out[i - 1] < 0 && v >= 0 ? 1 : 0), 0);
  };
  it('jede Taste klingt in ihrer Tonhöhe; `key` und `pitch_keycenter` setzen den Grundton', () => {
    const map = '<region> sample=s pitch_keycenter=60';
    expect(Math.abs(crossings(60, map) - 110)).toBeLessThanOrEqual(1);
    expect(Math.abs(crossings(72, map) - 220)).toBeLessThanOrEqual(1);
    expect(Math.abs(crossings(48, map) - 55)).toBeLessThanOrEqual(1);
    expect(Math.abs(crossings(36, '<region> sample=s key=36') - 110)).toBeLessThanOrEqual(1);
  });
  it('nach dem Loslassen wird die Stimme frei', () => {
    const bank = new SfzVoiceBank(SR);
    bank.load('<region> sample=s', { s: new Float32Array(SR).fill(0.5) });
    bank.noteOn(60, 100);
    bank.renderBlock(new Float32Array(128), 128);
    bank.noteOff(60);
    bank.renderBlock(new Float32Array(SR / 8), SR / 8);
    expect(bank.hasActiveVoices()).toBe(false);
  });
});
