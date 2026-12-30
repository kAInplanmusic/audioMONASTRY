// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  write: vi.fn(), setDrumKit: vi.fn(), drums: vi.fn(), capture: vi.fn(), step: null as ((s: number) => void) | null,
  samples: { samples: [], addSample: () => {}, pendingSample: null, setPendingSample: () => {}, takeoverRequest: null, clearTakeoverRequest: () => {} },
  midi: { outputs: [] },
  clock: { ports: [], connected: false, enabled: false, setEnabled: () => {}, outputId: '', setOutputId: () => {},
    clockOut: { stop: () => {}, start: () => {}, setBpm: () => {}, isRunning: () => false, emitStep: () => {} } },
  catalog: [],
}));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: false } }) }));
vi.mock('../src/context/SampleContext', () => ({
  useSamples: () => m.samples,
}));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'test-user' } }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => true,
  readPluginSettings: () => null,
  writePluginSettings: m.write,
}));
vi.mock('../src/hooks/useMIDI', () => ({ useMIDI: () => m.midi }));
vi.mock('../src/hooks/useMidiClockOut', () => ({
  useMidiClockOut: () => m.clock,
}));
vi.mock('../src/components/Scratchpad', () => ({ Scratchpad: () => null, default: () => null }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => m.catalog }));
vi.mock('../src/utils/audioEngine', async (orig) => ({ ...(await orig<Record<string, unknown>>()),
  audioEngine: {
    setDrumKit: m.setDrumKit, recordDrumCapture: m.capture, drums: { set: m.drums, onStep: (f: (s: number) => void) => { m.step = f; return () => {}; } }, getSequencerPatterns: () => null, addPatternListener: () => () => {},
    setSwing: () => {}, triggerDrumSound: async () => {}, loadTrackSample: async () => {}, getTrackSampleUrl: () => null,
    synti: { onStep: () => () => {}, sampleStatus: () => null, subscribe: () => () => {} },
  },
}));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { DrumMachineTerminal } from '../src/components/DrumMachineTerminal';
import { SamplerTerminal } from '../src/components/SamplerTerminal';
import { DRUM_KITS } from '../src/data/drumKits';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('drumMONK follows session settings live', () => {
  it('applies kit, pattern and step samples, switches the engine kit, writes nothing back', () => {
    render(<DrumMachineTerminal />);
    m.write.mockClear();
    const kit = DRUM_KITS.find((k) => k.id !== 'tr-808') ?? DRUM_KITS[0];
    const sound = kit.sounds[0].id;
    const steps = Array(16).fill(false); steps[2] = true;
    act(() => emitPluginSettings('drumsampler', { kit: kit.id, patterns: { [`A:${kit.id}:${sound}`]: steps }, stepSamples: {} }));
    expect(m.setDrumKit).toHaveBeenLastCalledWith(kit.id);
    expect((screen.getByLabelText('Drum-Kit (Modell)') as HTMLSelectElement).value).toBe(kit.id);
    expect(screen.getByRole('button', { name: 'Step 3', pressed: true })).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });

  it('gibt das Muster mit Step-Sample an den Audio-Takt; der Schritt selbst löst nur das Protokoll aus', () => {
    const { unmount } = render(<DrumMachineTerminal isPlaying />);
    const sound = DRUM_KITS.find((k) => k.id === 'tr-808')!.sounds[0].id, key = `A:tr-808:${sound}`;
    const steps = Array(32).fill(false); steps[2] = true; steps[20] = true;
    const sample = { id: 's', name: 'Clap', category: 'highs', type: 'Clap', url: 'blob:clap' };
    act(() => emitPluginSettings('drumsampler', { kit: 'tr-808', patterns: { [key]: steps }, stepSamples: { [key]: { 2: sample } }, stepCount: 32 }));
    const seq = m.drums.mock.lastCall![0];
    expect(seq.steps).toHaveLength(32);
    expect(seq.steps[2]).toEqual([{ soundId: sound, accent: 0.72, url: 'blob:clap' }]);
    // Schritt 21 von 32 kam früher nie dran: die Anzeige zählte nur bis 16.
    act(() => m.step?.(52));
    expect(m.capture.mock.calls).toEqual([['tr-808', sound, 1, 'drum-step']]);
    unmount();
    expect(m.drums).toHaveBeenLastCalledWith(null);
  });

  it('ignores an unknown kit and keeps the current engine kit', () => {
    render(<DrumMachineTerminal />);
    m.setDrumKit.mockClear();
    act(() => emitPluginSettings('drumsampler', { kit: 'gibt-es-nicht', patterns: {}, stepSamples: {} }));
    expect(m.setDrumKit).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Drum-Kit (Modell)') as HTMLSelectElement).value).toBe('tr-808');
  });
});

describe('syntisampler › sampler follows session settings live', () => {
  it('applies sequencer steps from the section without echo', () => {
    render(<SamplerTerminal />);
    m.write.mockClear();
    const seq = Array(16).fill(false); seq[4] = true;
    act(() => emitPluginSettings('syntisampler', { sampler: { seqs: { 'A:0': seq }, stepPitches: {}, quantize: true, seqCount: 16, bank: 'A', pads: { A: [{ url: 'blob:x', name: 'Kick', pitch: 3 }], B: [] } } }));
    expect(screen.getByRole('button', { name: 'Pad 1 Step 5', pressed: true })).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });
});
