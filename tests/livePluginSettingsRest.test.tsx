// @vitest-environment jsdom
// H1–H4 Rest: syntisampler › MPC/Synth, instru, Piano-Roll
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
    setSwing: vi.fn(), setDrumKit: vi.fn(), automateItSynthParam: vi.fn(),
    setWorkletParam: vi.fn(), setDynamicsParams: vi.fn(),
  },
  sampleLoad: vi.fn(async (_url: string) => true), instLoad: vi.fn(async () => {}),
  samples: { samples: [], addSample: () => {}, pendingSample: null, setPendingSample: () => {}, takeoverRequest: null, clearTakeoverRequest: () => {} },
}));

vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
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
vi.mock('../src/components/Scratchpad', () => ({ Scratchpad: () => null, default: () => null }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => [] }));
vi.mock('../src/core/instrument/InstrumentBackend', () => ({
  instrumentBackend: { load: m.instLoad, loadSample: m.sampleLoad, noteOn: () => {}, noteOff: () => {}, current: () => null, handleProgramChange: async () => {} },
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
      if (prop === 'drums') return { set: () => {}, onStep: () => () => {} };
      if (prop === 'synti') return { onStep: () => () => {}, sampleStatus: () => null, subscribe: () => () => {}, noteOff: () => {} };
      return () => undefined;
    },
  }),
}));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { McpTerminal } from '../src/components/McpTerminal';
import { SynthesizerTerminal } from '../src/components/SynthesizerTerminal';
import { InstrumentsTerminal } from '../src/components/InstrumentsTerminal';
import { DrumMachineTerminal } from '../src/components/DrumMachineTerminal';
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

  it('folgt einem fremden Stand (Schritte, Swing) ohne Echo; Undo stellt ihn wieder her', () => {
    render(<McpTerminal />);
    m.write.mockClear();
    act(() => emitPluginSettings('syntisampler', state(0.4, [2])));
    expect(screen.getByRole('button', { name: 'Step 3', pressed: true })).toBeTruthy();
    expect(screen.getByRole('slider', { name: /Swing/ }).getAttribute('aria-valuetext')).toBe('40%');
    act(() => emitPluginSettings('syntisampler', state(0.1, [5])));
    act(() => emitPluginSettings('syntisampler', state(0.4, [2])));
    expect(screen.getByRole('button', { name: 'Step 3', pressed: true })).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
    // Der Swing der MPC gilt nur für ihre Pads, nicht für den Transport.
    expect(m.engine.setSwing).not.toHaveBeenCalled();
  });

  it('neuer Halter beginnt mit dem Stand der Session (kein Vorgabe-Schreiben beim Öffnen)', () => {
    m.read.mockImplementation(() => ({ bank: 'B', seqCount: 16, swing: 0.3, patterns: {}, padSamples: {} }));
    render(<McpTerminal />);
    expect(screen.getByRole('heading', { name: /Bank B/ })).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });
});

describe('syntisampler › Synth live', () => {
  const synth = (cutoff: number, on: number[]) => ({
    synth: { patch: { name: 'Fremd', layers: [{ source: 'va', filter: 2, cutoff }] }, notes: Array.from({ length: 16 }, (_, i) => (on.includes(i) ? 60 : 0)) },
  });

  it('folgt Klang und Noten ohne Echo; Undo stellt den Cutoff wieder her', () => {
    render(<SynthesizerTerminal />);
    m.write.mockClear();
    const cutoff = () => screen.getByRole('slider', { name: /^Eckfrequenz/ }).getAttribute('aria-valuetext');
    act(() => emitPluginSettings('syntisampler', synth(3000, [1])));
    const shown = cutoff();
    expect(screen.getByRole('button', { name: 'Step 2', pressed: true })).toBeTruthy();
    expect((screen.getByLabelText('Klang wählen') as HTMLSelectElement).selectedOptions[0].textContent).toBe('Fremd (geändert)');
    act(() => emitPluginSettings('syntisampler', synth(800, [])));
    expect(cutoff()).not.toBe(shown);
    act(() => emitPluginSettings('syntisampler', synth(3000, [1])));
    expect(cutoff()).toBe(shown);
    expect(m.write).not.toHaveBeenCalled();
    // Der Cutoff gehört syntisamplerMONK allein: instruMONK hört nichts davon.
    expect(m.engine.automateItSynthParam).not.toHaveBeenCalled();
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

  it('ein eigenes Sample gehört zum Stand: der nächste Halter hört es, Undo bringt das Instrument zurück', async () => {
    render(<InstrumentsTerminal />);
    m.write.mockClear();
    const base = { instrumentId: inst.id, activeCategory: 'Alle', playView: 'keys' };
    act(() => emitPluginSettings('instru', base));
    m.instLoad.mockClear();
    await act(async () => emitPluginSettings('instru', { ...base, sampleUrl: '/x.wav', sampleName: 'Glas' }));
    expect(m.sampleLoad).toHaveBeenCalledWith('/x.wav');
    expect(m.instLoad).not.toHaveBeenCalled();
    expect(screen.getByText('Glas liegt auf den Tasten')).toBeTruthy();
    await act(async () => emitPluginSettings('instru', base));
    expect(m.instLoad).toHaveBeenLastCalledWith(inst.id);
    expect(screen.getByText('Sample hierher ziehen')).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });
});

describe('drumsampler play options live', () => {
  const drum = (swing: number, bank: 'A' | 'B', stepCount: 16 | 32) => ({ kit: 'tr-808', patterns: {}, stepSamples: {}, swing, flam: true, roll: false, bank, chain: false, stepCount });

  it('swing/flam/bank/steps follow the session (engine swing), no echo', () => {
    render(<DrumMachineTerminal />);
    m.write.mockClear(); m.engine.setSwing.mockClear();
    act(() => emitPluginSettings('drumsampler', drum(0.5, 'B', 32)));
    expect(m.engine.setSwing).toHaveBeenLastCalledWith(0.5);
    expect(screen.getByRole('button', { name: 'Step 32', pressed: false })).toBeTruthy();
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

describe('non-holder cannot write (store guard)', () => {
  it.each([
    ['syntisampler', 'mpc'], ['syntisampler', 'synth'], ['instru', undefined], ['dsp', undefined], ['drumsampler', undefined],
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
