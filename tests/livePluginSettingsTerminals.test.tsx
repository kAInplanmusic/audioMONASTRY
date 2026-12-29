// @vitest-environment jsdom
import React from 'react';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ setMasteringParams: vi.fn() }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: false } }) }));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => ({ samples: [], addSample: vi.fn() }) }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'test-user', onWaveformPeak: () => () => {}, onSessionEndpoints: () => () => {} } }));
vi.mock('../src/utils/pluginSettings', () => ({
  isPluginSettingsHolder: () => true,
  mergeKnown: (defaults: Record<string, unknown>, saved: unknown) => {
    const out = { ...defaults };
    if (saved && typeof saved === 'object') for (const [k, v] of Object.entries(saved)) if (k in defaults && typeof v === typeof defaults[k]) out[k] = v;
    return out;
  },
  readPluginSettings: () => null,
  writePluginSettings: () => {},
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: { setDspParam: vi.fn(), setMasteringParams: m.setMasteringParams, createVisualAnalyser: () => null, disconnectVisualAnalyser: vi.fn() } }));
vi.mock('../src/components/am/amUi', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  return { ...real, AmCard: ({ children, title }: { children: ReactNode; title: string }) => <section>{title}{children}</section> };
});

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { SongMonkTerminal } from '../src/components/SongMonkTerminal';
import { SoundTerminal } from '../src/components/SoundTerminal';
import { DspRack } from '../src/components/am/DspRack';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('open terminals follow external plugin settings', () => {
  it('songMONK shows the new prompt', () => {
    render(<SongMonkTerminal />);
    act(() => emitPluginSettings('song', { prompt: 'Undo-Prompt', style: 'x', bpm: 120, duration: 8 }));
    expect((screen.getByLabelText('Song-Prompt') as HTMLTextAreaElement).value).toBe('Undo-Prompt');
  });

  it('soundMONK shows the new description', () => {
    render(<SoundTerminal />);
    act(() => emitPluginSettings('sound', { description: 'KI-Beschreibung', kind: 'bass' }));
    expect((screen.getByLabelText('Klang beschreiben') as HTMLTextAreaElement).value).toBe('KI-Beschreibung');
  });

  it('dspMONK shows and applies the new limiter state', () => {
    render(<DspRack />);
    act(() => emitPluginSettings('dsp', { backendMain: { limOn: true, limCeiling: -6 } }));
    expect(m.setMasteringParams).toHaveBeenLastCalledWith(expect.objectContaining({ ceiling: 10 ** (-6 / 20), ratio: 20 }));
    fireEvent.click(screen.getByRole('button', { name: 'Quellen' }));
    fireEvent.click(screen.getByRole('button', { name: 'Modul Limiter' }));
    expect(screen.getByRole('button', { name: 'Limiter ein/aus' }).getAttribute('aria-pressed')).toBe('true');
  });
});
