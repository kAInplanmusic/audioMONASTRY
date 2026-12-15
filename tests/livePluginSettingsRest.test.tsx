// @vitest-environment jsdom
// H1–H4 Rest: syntisampler › MPC/Synth, instru, dsp (DSPTerminal), Piano-Roll
// und drumsampler-Spieloptionen folgen dem Session-Stand live (Undo/Redo,
// Delegation, Halterwechsel) – UI und Engine, ohne Echo-Schreiben.
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  write: vi.fn(),
  read: vi.fn((): unknown => null),
  lock: { active: false, lockedBy: null as string | null },
  engine: {
    setSwing: vi.fn(), setDrumKit: vi.fn(), automateItSynthParam: vi.fn(), setGranularParams: vi.fn(),
    setFm6Patch: vi.fn(), setWorkletParam: vi.fn(), setDynamicsParams: vi.fn(),
  },
  instLoad: vi.fn(async () => {}),
  samples: { samples: [], addSample: () => {}, pendingSample: null, setPendingSample: () => {}, takeoverRequest: null, clearTakeoverRequest: () => {} },
}));

vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: m.lock }) }));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => m.samples }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me' } }));
vi.mock('../src/utils/pluginSettings', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isPluginSettingsHolder: () => true,
  readPluginSettings: m.read,
  writePluginSettings: m.write,
}));
vi.mock('../src/hooks/useMIDI', () => ({ useMIDI: () => ({ outputs: [] }) }));
vi.mock('../src/hooks/useMidiClockOut', () => ({
  useMidiClockOut: () => ({ ports: [], connected: false, enabled: false, setEnabled: () => {}, outputId: '', setOutputId: () => {},
    clockOut: { stop: () => {}, start: () => {}, setBpm: () => {}, isRunning: () => false, emitStep: () => {} } }),
}));
vi.mock('../src/audio/wasm/WasmPluginHost', () => ({
  WasmPluginHost: class { loadPlugin() { return Promise.reject(new Error('kein wasm')); } setParameter() {} dispose() {} },
}));
vi.mock('../src/components/Scratchpad', () => ({ Scratchpad: () => null, default: () => null }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => [] }));
vi.mock('../src/components/dsp/OptionalDspPanel', () => ({ OptionalDspPanel: () => null }));
vi.mock('../src/core/instrument/InstrumentBackend', () => ({
  instrumentBackend: { load: m.instLoad, noteOn: () => {}, noteOff: () => {}, current: () => null, handleProgramChange: async () => {} },
}));
vi.mock('../src/core/adapters', () => ({
  webMIDIAdapter: { onControl: () => {}, connect: async () => {}, disconnect: () => {} },
}));
vi.mock('../src/utils/audioEngine', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  audioEngine: new Proxy(m.engine as Record<string, unknown>, {
    get: (target, prop: string) => {
      if (prop in target) return target[prop];
      if (prop === 'addStepListener' || prop === 'addPatternListener') return () => () => {};
      if (prop === 'getSequencerPatterns') return () => null;
      if (prop === 'getAudioHealth') return () => ({ state: 'running', sampleRate: 48000, baseLatencyMs: 0 });
      if (prop === 'v2LiveSink') return null;
      if (prop === 'ensureSynthGraph') return async () => {};
      return () => undefined;
    },
  }),
}));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { McpTerminal } from '../src/components/McpTerminal';
import { SynthesizerTerminal } from '../src/components/SynthesizerTerminal';
import { InstrumentsTerminal } from '../src/components/InstrumentsTerminal';
import { DSPTerminal } from '../src/components/DSPTerminal';
import { DrumMachineTerminal } from '../src/components/DrumMachineTerminal';
import { PianoRollTerminal } from '../src/components/am/PianoRollTerminal';
import { createPianoRollStore } from '../src/core/sequencer/pianoRollStore';
import { PluginSettingsStore } from '../src/core/session/pluginSettingsSync';
import { SYNTHESIS_INSTRUMENTS } from '../src/core/instrument/catalog';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  m.lock = { active: false, lockedBy: null };
  m.read.mockImplementation(() => null);
});

const steps = (on: number[], n = 16) => Array.from({ length: n }, (_, i) => on.includes(i));

describe('syntisampler › MPC live', () => {
  const state = (swing: number, on: number[]) => ({ mpc: { bank: 'A', seqCount: 16, swing, patterns: { 'A:0': steps(on) }, padSamples: {} } });

  it('follows an outside update (UI + engine swing) without echo', () => {
    render(<McpTerminal />);
    m.write.mockClear(); m.engine.setSwing.mockClear();
    act(() => emitPluginSettings('syntisampler', state(0.4, [2])));
    expect(screen.getByLabelText('Step 3 aus')).toBeTruthy();
    expect(m.engine.setSwing).toHaveBeenLastCalledWith(0.4);
    expect(m.write).not.toHaveBeenCalled();
  });

  it('undo result restores the engine swing', () => {
    render(<McpTerminal />);
    act(() => emitPluginSettings('syntisampler', state(0.4, [2])));
    act(() => emitPluginSettings('syntisampler', state(0.1, [5])));
    m.write.mockClear();
    act(() => emitPluginSettings('syntisampler', state(0.4, [2])));
    expect(m.engine.setSwing).toHaveBeenLastCalledWith(0.4);
    expect(screen.getByLabelText('Step 3 aus')).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });

  it('new holder starts with the session state (no default write before load)', () => {
    m.read.mockImplementation(() => ({ bank: 'B', seqCount: 16, swing: 0.3, patterns: {}, padSamples: {} }));
    render(<McpTerminal />);
    expect(m.write).not.toHaveBeenCalledWith('syntisampler', expect.objectContaining({ bank: 'A' }), { section: 'mpc' });
    expect(m.engine.setSwing).toHaveBeenCalledWith(0.3);
  });
});

describe('syntisampler › Synth live', () => {
  const synth = (cutoff: number, on: number[], targetChannel = 'channel4') => ({
    synth: { cutoff, decay: 0.2, engine: 'FM', targetChannel, seq: Array.from({ length: 16 }, (_, i) => (on.includes(i) ? 440 : 0)),
      seqSemi: 0, fm6PatchIdx: 1, grainSize: 512, grainDensity: 20, grainPitch: 1, grainFreeze: false },
  });

  it('applies engine, routing, steps, FM patch and granular params without echo', () => {
    render(<SynthesizerTerminal />);
    m.write.mockClear(); m.engine.automateItSynthParam.mockClear();
    act(() => emitPluginSettings('syntisampler', synth(3000, [1], 'channel6')));
    expect(m.engine.automateItSynthParam).toHaveBeenLastCalledWith('cutoff', 3000, 0.02);
    expect(m.engine.setGranularParams).toHaveBeenLastCalledWith(expect.objectContaining({ grainSize: 512 }));
    expect(m.engine.setFm6Patch).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Routing-Ziel') as HTMLSelectElement).value).toBe('channel6');
    expect(screen.getByLabelText('Step 2 aus')).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });

  it('undo result restores the engine cutoff', () => {
    render(<SynthesizerTerminal />);
    act(() => emitPluginSettings('syntisampler', synth(3000, [1])));
    act(() => emitPluginSettings('syntisampler', synth(800, [1])));
    act(() => emitPluginSettings('syntisampler', synth(3000, [1])));
    expect(m.engine.automateItSynthParam).toHaveBeenLastCalledWith('cutoff', 3000, 0.02);
  });
});

describe('instru live', () => {
  const inst = SYNTHESIS_INSTRUMENTS[0];
  const other = SYNTHESIS_INSTRUMENTS[1];

  it('loads the instrument in the backend and follows category/view, no echo', () => {
    render(<InstrumentsTerminal />);
    m.write.mockClear();
    act(() => emitPluginSettings('instru', { instrumentId: inst.id, activeCategory: 'Alle', playView: 'pads' }));
    expect(m.instLoad).toHaveBeenLastCalledWith(inst.id);
    expect((screen.getByLabelText('Instrument wählen') as HTMLSelectElement).value).toBe(String(inst.id));
    expect(m.write).not.toHaveBeenCalled();
  });

  it('does not reload the same instrument; undo reloads the previous one', () => {
    render(<InstrumentsTerminal />);
    act(() => emitPluginSettings('instru', { instrumentId: inst.id, activeCategory: 'Alle', playView: 'keys' }));
    act(() => emitPluginSettings('instru', { instrumentId: inst.id, activeCategory: 'Alle', playView: 'pads' }));
    expect(m.instLoad).toHaveBeenCalledTimes(1);
    act(() => emitPluginSettings('instru', { instrumentId: other.id, activeCategory: 'Alle', playView: 'pads' }));
    act(() => emitPluginSettings('instru', { instrumentId: inst.id, activeCategory: 'Alle', playView: 'pads' }));
    expect(m.instLoad).toHaveBeenLastCalledWith(inst.id);
    expect(m.instLoad).toHaveBeenCalledTimes(3);
  });
});

describe('dsp (DSPTerminal) live', () => {
  const dsp = (cutoff: number, oversampling: number, enabled: boolean) => ({
    power: true,
    autoParams: { cutoff, resonance: 0.4, modIndex: 5, gain: 0.8, lfoRate: 0, lfoDepth: 0 },
    dynamics: { enabled, gateEnabled: false, dynEqEnabled: false, threshold: -18, ratio: 3, attack: 0.01, release: 0.12, makeup: 0,
      gateThreshold: -60, gateRange: 40, dynEqFreq: 3000, dynEqQ: 4, dynEqThreshold: -24, dynEqRange: 12 },
    engine: { oversampling, lookahead: 1.5, transient: 0.8, stereoLink: 1 },
  });

  it('sends only changed params to the engine (ramped), no echo', () => {
    render(<DSPTerminal />);
    m.write.mockClear(); m.engine.automateItSynthParam.mockClear();
    act(() => emitPluginSettings('dsp', dsp(5000, 4, true)));
    expect(m.engine.automateItSynthParam).toHaveBeenCalledTimes(1);
    expect(m.engine.automateItSynthParam).toHaveBeenCalledWith('cutoff', 5000, 0.02);
    expect(m.engine.setWorkletParam).toHaveBeenCalledWith('oversampling', 4);
    expect(m.engine.setDynamicsParams).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
    expect(m.write).not.toHaveBeenCalled();
  });

  it('undo result restores the engine state', () => {
    render(<DSPTerminal />);
    act(() => emitPluginSettings('dsp', dsp(5000, 4, true)));
    act(() => emitPluginSettings('dsp', dsp(900, 2, false)));
    act(() => emitPluginSettings('dsp', dsp(5000, 4, true)));
    expect(m.engine.automateItSynthParam).toHaveBeenLastCalledWith('cutoff', 5000, 0.02);
    expect(m.engine.setWorkletParam).toHaveBeenLastCalledWith('oversampling', 4);
    expect(m.engine.setDynamicsParams).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: true }));
  });
});

describe('drumsampler play options live', () => {
  const drum = (swing: number, bank: 'A' | 'B', stepCount: 16 | 32) => ({ kit: 'tr-808', patterns: {}, stepSamples: {}, swing, flam: true, roll: false, bank, chain: false, stepCount });

  it('swing/flam/bank/steps follow the session (engine swing), no echo', () => {
    render(<DrumMachineTerminal />);
    m.write.mockClear(); m.engine.setSwing.mockClear();
    act(() => emitPluginSettings('drumsampler', drum(0.5, 'B', 32)));
    expect(m.engine.setSwing).toHaveBeenLastCalledWith(0.5);
    expect(screen.getByLabelText('Step 32 an')).toBeTruthy();
    expect(screen.getByText('FLAM').closest('button')?.getAttribute('aria-pressed')).toBe('true');
    expect(m.write).not.toHaveBeenCalled();
  });

  it('own change writes the options into the session state once', () => {
    render(<DrumMachineTerminal />);
    m.write.mockClear();
    act(() => { screen.getByText('ROLL').closest('button')?.click(); });
    expect(m.write).toHaveBeenCalledTimes(1);
    expect(m.write).toHaveBeenLastCalledWith('drumsampler', expect.objectContaining({ roll: true, swing: 0, bank: 'A', stepCount: 16 }));
  });

  it('new holder starts with saved swing at the engine', () => {
    m.read.mockImplementation(() => drum(0.25, 'A', 16));
    render(<DrumMachineTerminal />);
    expect(m.engine.setSwing).toHaveBeenCalledWith(0.25);
  });

  it('non-holder controls are disabled', () => {
    m.lock = { active: true, lockedBy: 'other' };
    render(<DrumMachineTerminal />);
    expect((screen.getByText('FLAM').closest('button') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Piano-Roll live', () => {
  it('replaces notes on every session update (also after first load), no echo', () => {
    const store = createPianoRollStore();
    render(<PianoRollTerminal store={store} />);
    const note = (pitch: number) => ({ id: `n${pitch}`, pitch, start: 0, length: 1, velocity: 100 });
    act(() => emitPluginSettings('pianoroll', { version: 1, tracks: { channel1: [note(60)] } }));
    act(() => emitPluginSettings('pianoroll', { version: 1, tracks: { channel1: [note(62), note(64)] } }));
    expect(store.getSnapshot().tracks.channel1?.map((n) => n.pitch)).toEqual([62, 64]);
    expect(screen.getByText(/2 Noten/)).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });
});

describe('non-holder cannot write (store guard)', () => {
  it.each([
    ['syntisampler', 'mpc'], ['syntisampler', 'synth'], ['instru', undefined], ['dsp', undefined], ['drumsampler', undefined], ['pianoroll', undefined],
  ])('%s %s', (id, section) => {
    vi.useFakeTimers();
    const send = vi.fn();
    const store = new PluginSettingsStore({
      send, getGeneration: () => null, isHolder: () => false,
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    store.write(id, { a: 1 }, section);
    store.flushAll();
    vi.runAllTimers();
    expect(send).not.toHaveBeenCalled();
    expect(store.read(id, section)).toBeNull();
    vi.useRealTimers();
  });
});
