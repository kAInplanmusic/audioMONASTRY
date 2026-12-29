// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  write: vi.fn(), setDrumKit: vi.fn(), pad: vi.fn(async () => {}), step: null as ((s: number) => void) | null,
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
    setDrumKit: m.setDrumKit, playPadSample: m.pad, recordDrumCapture: () => {}, addStepListener: (f: (s: number) => void) => { m.step = f; return () => {}; }, getSequencerPatterns: () => null, addPatternListener: () => () => {},
    setSwing: () => {}, triggerDrumSound: async () => {}, loadTrackSample: async () => {}, getTrackSampleUrl: () => null,
    synti: { onStep: () => () => {}, sampleStatus: () => null, subscribe: () => () => {} },
  },
}));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { DrumMachineTerminal } from '../src/components/DrumMachineTerminal';
import { SamplerTerminal } from '../src/components/SamplerTerminal';
import { SOURCE_CHANNEL } from '../src/plugins/sourceChannels';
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

  it('spielt ein Step-Sample auf dem Bus des drumsamplerMONK statt über ein eigenes <audio>', () => {
    const audio = vi.fn();
    vi.stubGlobal('Audio', audio);
    render(<DrumMachineTerminal isPlaying />);
    const key = `A:tr-808:${DRUM_KITS.find((k) => k.id === 'tr-808')!.sounds[0].id}`;
    const steps = Array(16).fill(false); steps[2] = true;
    const sample = { id: 's', name: 'Clap', category: 'highs', type: 'Clap', url: 'blob:clap' };
    act(() => emitPluginSettings('drumsampler', { kit: 'tr-808', patterns: { [key]: steps }, stepSamples: { [key]: { 2: sample } } }));
    act(() => m.step?.(2));
    expect(m.pad.mock.calls).toEqual([[SOURCE_CHANNEL.drumsampler, 'blob:clap', 0.9]]);
    expect(audio).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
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
    expect(screen.getByLabelText('Pad 1 Step 5 aus')).toBeTruthy();
    expect(m.write).not.toHaveBeenCalled();
  });
});
