import { beforeEach, describe, expect, it, vi } from 'vitest';

const { noteOn, noteOff, handleProgramChange, controlChange, pitchBend } = vi.hoisted(() => ({
  noteOn: vi.fn(),
  noteOff: vi.fn(),
  handleProgramChange: vi.fn(),
  controlChange: vi.fn(),
  pitchBend: vi.fn(),
}));

vi.mock('../src/core/instrument/InstrumentBackend', () => ({
  instrumentBackend: { noteOn, noteOff, handleProgramChange, controlChange, pitchBend },
  InstrumentBackend: class {},
}));

import { dispatchInstrumentControl, velocityToMidi } from '../src/core/instrument/instrumentControl';

describe('instrumentControl – ControlMessage → IInstrumentBackend', () => {
  beforeEach(() => {
    noteOn.mockClear();
    noteOff.mockClear();
    handleProgramChange.mockClear();
    controlChange.mockClear();
    pitchBend.mockClear();
  });

  it('noteOn: 7-Bit-Velocity wird auf 0..1 skaliert', () => {
    dispatchInstrumentControl({ kind: 'noteOn', idNum: 60, value: 127, channel: 1 });
    expect(noteOn).toHaveBeenCalledWith(60, 1);

    dispatchInstrumentControl({ kind: 'noteOn', idNum: 64, value: 64, channel: 2 });
    expect(noteOn).toHaveBeenCalledWith(64, 64 / 127);
  });

  it('noteOff: löst noteOff aus (idNum irrelevant)', () => {
    dispatchInstrumentControl({ kind: 'noteOff', idNum: 60, value: 0, channel: 1 });
    expect(noteOff).toHaveBeenCalledOnce();
  });

  it('program: reicht an handleProgramChange weiter', () => {
    dispatchInstrumentControl({ kind: 'program', idNum: 25, value: 25, channel: 3 });
    expect(handleProgramChange).toHaveBeenCalledWith(25, 3);
  });

  it('cc: Controller und 7-Bit-Wert gehen an controlChange', () => {
    dispatchInstrumentControl({ kind: 'cc', idNum: 64, value: 127, channel: 1 });
    dispatchInstrumentControl({ kind: 'cc', idNum: 7, value: 100, channel: 1 });
    expect(controlChange).toHaveBeenNthCalledWith(1, 64, 127);
    expect(controlChange).toHaveBeenNthCalledWith(2, 7, 100);
  });

  it('pitch: 14-Bit-Wert geht an pitchBend', () => {
    dispatchInstrumentControl({ kind: 'pitch', idNum: 0, value: 16383, channel: 1 });
    expect(pitchBend).toHaveBeenCalledWith(16383);
  });

  it('ignoriert Transport/Aftertouch (kein Instrumenten-Event)', () => {
    dispatchInstrumentControl({ kind: 'start', idNum: 0, value: 0, channel: 1 });
    dispatchInstrumentControl({ kind: 'channelAftertouch', idNum: 0, value: 50, channel: 1 });
    expect(noteOn).not.toHaveBeenCalled();
    expect(noteOff).not.toHaveBeenCalled();
    expect(handleProgramChange).not.toHaveBeenCalled();
    expect(controlChange).not.toHaveBeenCalled();
    expect(pitchBend).not.toHaveBeenCalled();
  });

  it('velocityToMidi rundet und klemmt auf 0..127', () => {
    expect(velocityToMidi(0)).toBe(0);
    expect(velocityToMidi(1)).toBe(127);
    expect(velocityToMidi(0.5)).toBe(64);
    expect(velocityToMidi(-0.2)).toBe(0);
    expect(velocityToMidi(1.5)).toBe(127);
  });
});
