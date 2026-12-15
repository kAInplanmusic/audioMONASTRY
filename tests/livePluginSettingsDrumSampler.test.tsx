// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  write: vi.fn(), setDrumKit: vi.fn(),
  samples: { samples: [], addSample: () => {}, pendingSample: null, setPendingSample: () => {}, takeoverRequest: null, clearTakeoverRequest: () => {} },
  midi: { outputs: [] },
  clock: { ports: [], connected: false, enabled: false, setEnabled: () => {}, outputId: '', setOutputId: () => {},
    clockOut: { stop: () => {}, start: () => {}, setBpm: () => {}, isRunning: () => false, emitStep: () => {} } },
  catalog: [],
}));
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
    setDrumKit: m.setDrumKit, addStepListener: () => () => {}, getSequencerPatterns: () => null, addPatternListener: () => () => {},
    setSwing: () => {}, triggerDrumSound: async () => {}, loadTrackSample: async () => {}, getTrackSampleUrl: () => null,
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
    expect(screen.getByLabelText('Step 3 aus')).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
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
    act(() => emitPluginSettings('syntisampler', { sampler: { seqs: { 'A:0': seq }, stepPitches: {}, quantize: true, seqCount: 16, bank: 'A', pads: { A: [{ pitch: 3 }], B: [] } } }));
    expect(screen.getByLabelText('Pad 1 Step 5 aus')).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });
});
