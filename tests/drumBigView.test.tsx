// @vitest-environment jsdom
/** drumsamplerMONK groß: dieselben Drums, nur in Fingergröße (Betreiber 2026-12-30). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const transport = vi.hoisted(() => vi.fn());
const { engine, writes, lock } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const patterns: Record<string, boolean[]> = {};
  const engine = {
    patterns,
    listeners,
    triggerDrumSound: vi.fn(async () => {}),
    recordDrumCapture: vi.fn(),
    setDrumKit: vi.fn(),
    setSwing: vi.fn(),
    drums: { set: vi.fn(), onStep: () => () => {} },
    getSequencerPatterns: () => {
      const out: Record<string, boolean[]> = {};
      for (const k of Object.keys(patterns)) out[k] = [...patterns[k]];
      return out;
    },
    addPatternListener: (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
  };
  return {
    engine,
    writes: [] as Array<{ id: string; s: Record<string, unknown> }>,
    lock: { active: false, lockedBy: '' },
  };
});

vi.mock('../src/utils/audioEngine', () => ({ audioEngine: { ...engine, readMeterValues: () => null } }));
vi.mock('../src/utils/pluginSettings', () => ({
  readPluginSettings: () => null,
  writePluginSettings: (id: string, s: Record<string, unknown>) => { writes.push({ id, s }); },
}));
vi.mock('../src/context/SampleContext', () => ({
  useSamples: () => ({
    addSample: vi.fn(), pendingSample: null, setPendingSample: vi.fn(), takeoverRequest: null,
    clearTakeoverRequest: vi.fn(), setSelectedSample: vi.fn(),
  }),
}));
vi.mock('../src/hooks/usePluginState', () => ({
  usePluginState: () => ({ state: 'PRO', lockStatus: lock, updateState: vi.fn() }),
}));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/core/session/pluginTransport', () => ({ readPluginTransport: () => ({ playing: true, at: 0 }), setPluginTransport: transport }));
vi.mock('../src/hooks/useMIDI', () => ({ useMIDI: () => ({ outputs: [] }) }));
vi.mock('../src/hooks/useMidiClockOut', () => ({
  useMidiClockOut: () => ({
    enabled: false, connected: false, ports: [], portId: '', setEnabled: vi.fn(), selectPort: vi.fn(),
    clockOut: { stop: vi.fn(), start: vi.fn(), setBpm: vi.fn(), isRunning: () => false, emitStep: vi.fn() },
  }),
}));
vi.mock('../src/components/MoaAssistant', () => ({ MoaAssistant: () => null }));
vi.mock('../src/components/SampleModuleWrapper', () => ({ SampleModuleWrapper: () => null }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'user-me', onConnectionState: (cb: (s: string) => void) => { cb('online'); return () => {}; } } }));

import { DrumMachineTerminal } from '../src/components/DrumMachineTerminal';
import { closeBigView, openBigView, readBigView, setOwnBigViews } from '../src/hooks/useBigView';

const big = () => within(screen.getByRole('dialog', { name: 'drumsamplerMONK groß' }));
const lastPatterns = () => writes.at(-1)!.s.patterns as Record<string, boolean[]>;

beforeEach(() => {
  writes.length = 0; lock.active = false; lock.lockedBy = '';
  engine.triggerDrumSound.mockClear(); transport.mockClear();
  setOwnBigViews(['drumsampler']); openBigView('drumsampler');
});
afterEach(() => { cleanup(); act(() => { closeBigView(); }); });

describe('drumsamplerMONK groß', () => {
  it('erscheint nur, wenn sie geöffnet ist', () => {
    render(<DrumMachineTerminal />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    act(() => { closeBigView(); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('spielt das Pad schon beim Berühren und nur einmal', () => {
    render(<DrumMachineTerminal />);
    const pad = big().getByRole('button', { name: 'Snare' });
    fireEvent.pointerDown(pad);
    expect(engine.triggerDrumSound).toHaveBeenCalledTimes(1);
    fireEvent.click(pad, { detail: 1 });
    expect(engine.triggerDrumSound).toHaveBeenCalledTimes(1);
    expect(pad.getAttribute('aria-pressed')).toBe('true');
    // Tastatur und Screenreader lösen nur einen Klick aus.
    fireEvent.click(pad, { detail: 0 });
    expect(engine.triggerDrumSound).toHaveBeenCalledTimes(2);
  });

  it('schreibt Steps in dasselbe Muster wie die Studio-Ansicht', () => {
    render(<DrumMachineTerminal />);
    fireEvent.click(big().getByRole('button', { name: 'Step 5' }));
    const [pattern] = Object.values(lastPatterns());
    expect(pattern[4]).toBe(true);
    expect(big().getByRole('button', { name: 'Step 5' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(big().getByRole('button', { name: 'Clear' }));
    expect(Object.values(lastPatterns())[0].some(Boolean)).toBe(false);
  });

  it('teilt 32 Steps auf zwei Seiten, damit die Tasten groß bleiben', () => {
    render(<DrumMachineTerminal />);
    fireEvent.click(big().getByRole('button', { name: '32' }));
    expect(big().getAllByRole('button', { name: /^Step \d+$/ })).toHaveLength(16);
    fireEvent.click(big().getByRole('button', { name: '17–32' }));
    fireEvent.click(big().getByRole('button', { name: 'Step 20' }));
    expect(Object.values(lastPatterns())[0][19]).toBe(true);
    // Zurück auf 16 darf nicht auf der leeren zweiten Seite hängen bleiben.
    fireEvent.click(big().getByRole('button', { name: '16' }));
    expect(big().getByRole('button', { name: 'Step 1' })).toBeTruthy();
  });

  it('stoppt und startet die Drums auf Main', () => {
    render(<DrumMachineTerminal />);
    fireEvent.click(big().getByRole('button', { name: 'drumsamplerMONK stoppen' }));
    expect(transport).toHaveBeenLastCalledWith('drumsampler', false);
    fireEvent.click(big().getByRole('button', { name: 'drumsamplerMONK spielen' }));
    expect(transport).toHaveBeenLastCalledWith('drumsampler', true);
  });

  it('sagt, wenn Main steht', () => {
    const { rerender } = render(<DrumMachineTerminal bpm={132} isPlaying={false} />);
    expect(big().getByText(/132 BPM · Main steht/)).toBeTruthy();
    rerender(<DrumMachineTerminal bpm={132} isPlaying />);
    expect(big().queryByText(/Main steht/)).toBeNull();
  });

  it('Escape führt zurück ins Studio', () => {
    render(<DrumMachineTerminal />);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(readBigView().current).toBeNull();
  });
});
