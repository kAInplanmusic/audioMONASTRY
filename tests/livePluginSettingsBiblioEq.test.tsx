// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
  const samplesCtx = { samples: [], addSample: () => {}, cloudEnabled: false, pushSampleToCloud: () => {}, syncCloudDatabase: () => {}, pendingSample: null };
  return { write: vi.fn(), updateEq: vi.fn(), holder: { value: true }, samplesCtx };
});
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: false } }) }));
vi.mock('../src/context/SampleContext', () => ({
  useSamples: () => m.samplesCtx,
}));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'test-user', subscribeDelegations: () => () => {}, getDelegations: (() => { const none = {}; return () => none; })() } }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => m.holder.value,
  readPluginSettings: () => null,
  writePluginSettings: m.write,
}));
vi.mock('../src/utils/audioEngine', async (orig) => ({ ...(await orig<Record<string, unknown>>()), audioEngine: { updateToneShiftEQ: m.updateEq } }));

vi.mock('../src/components/Scratchpad', () => ({ Scratchpad: () => null, default: () => null }));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { LibraryTerminal } from '../src/components/LibraryTerminal';
import { EQPluginTerminal } from '../src/components/EQPluginTerminal';

afterEach(() => { cleanup(); vi.clearAllMocks(); m.holder.value = true; });

const search = () => screen.getByLabelText('Bibliothek durchsuchen') as HTMLInputElement;
const gains = (n: number) => Array.from({ length: 10 }, (_, i) => (i === 0 ? n : 0));

describe('biblioMONK follows session settings live', () => {
  it('applies a foreign update after mount without writing it back', () => {
    render(<LibraryTerminal />);
    m.write.mockClear();
    act(() => emitPluginSettings('biblio', { folder: 'bass', query: 'kick', currentPage: 1, musicPage: 1 }));
    expect(search().value).toBe('kick');
    expect(m.write).not.toHaveBeenCalled();
  });

  it('keeps the state across a holder change and still writes own edits', () => {
    const { rerender } = render(<LibraryTerminal />);
    fireEvent.change(search(), { target: { value: 'snare' } });
    expect(m.write).toHaveBeenLastCalledWith('biblio', expect.objectContaining({ query: 'snare' }));
    m.holder.value = false;
    rerender(<LibraryTerminal />);
    expect(search().value).toBe('snare');
  });
});

describe('eqMONK follows session settings live', () => {
  it('applies a foreign update and pushes the 10 bands to the engine without echo', () => {
    render(<EQPluginTerminal />);
    m.write.mockClear();
    m.updateEq.mockClear();
    act(() => emitPluginSettings('eq', { gains: gains(6), power: true, ab: { slot: 'A', other: null } }));
    expect(m.updateEq).toHaveBeenCalledTimes(1);
    const bands = m.updateEq.mock.calls[0][0].bands as { gain: number }[];
    expect(bands).toHaveLength(10);
    expect(bands[0].gain).toBe(6);
    expect(m.write).not.toHaveBeenCalled();
  });

  it('keeps the applied state across a holder change; a repeated equal update is ignored', () => {
    const { rerender } = render(<EQPluginTerminal />);
    act(() => emitPluginSettings('eq', { gains: gains(-3), power: true }));
    m.updateEq.mockClear();
    m.holder.value = false;
    rerender(<EQPluginTerminal />);
    act(() => emitPluginSettings('eq', { gains: gains(-3), power: true }));
    expect(m.updateEq).not.toHaveBeenCalled();
    act(() => emitPluginSettings('eq', { gains: gains(4), power: true }));
    expect(m.updateEq.mock.calls[0][0].bands[0].gain).toBe(4);
  });
});
