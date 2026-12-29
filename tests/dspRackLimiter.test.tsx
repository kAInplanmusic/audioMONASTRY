// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { readPluginSettings, writePluginSettings, setMasteringParams } = vi.hoisted(() => ({
  readPluginSettings: vi.fn(),
  writePluginSettings: vi.fn(),
  setMasteringParams: vi.fn(),
}));

vi.mock('../src/utils/pluginSettings', () => ({ readPluginSettings, writePluginSettings }));
vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: { setDspParam: vi.fn(), setMasteringParams, createVisualAnalyser: () => null, disconnectVisualAnalyser: vi.fn() },
}));

vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ state: 'PRO', lockStatus: { active: true, lockedBy: 'me' }, updateState: () => {} }) }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me', onWaveformPeak: () => () => {}, onSessionEndpoints: () => () => {}, onSessionState: () => () => {} } }));

import { DspRack } from '../src/components/am/DspRack';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('dspMONK limiter ceiling', () => {
  it.each([
    { stored: null, expectedDb: -1 },
    { stored: { limCeiling: 0.98, backendMain: { limOn: true } }, expectedDb: -1 },
    { stored: { backendMain: { limOn: true, limCeiling: -6 } }, expectedDb: -6 },
    { stored: { limCeiling: 0, backendMain: { limOn: true } }, expectedDb: 0 },
  ])('applies $expectedDb dB to the engine for $stored', ({ stored, expectedDb }) => {
    readPluginSettings.mockReturnValue(stored);
    render(<DspRack />);
    if (stored === null) {
      fireEvent.click(screen.getByRole('button', { name: 'Quellen' }));
      fireEvent.click(screen.getByRole('button', { name: 'Modul Limiter' }));
      fireEvent.click(screen.getByRole('button', { name: 'Limiter ein/aus' }));
    }

    expect(setMasteringParams).toHaveBeenLastCalledWith(expect.objectContaining({
      ceiling: 10 ** (expectedDb / 20),
      ratio: 20,
    }));
    // H1–H4: eigener Abschnitt `dsp.rack` (alter flacher Stand wird übernommen).
    expect(writePluginSettings).toHaveBeenLastCalledWith('dsp', expect.objectContaining({
      limCeiling: expectedDb,
      limOn: true,
    }), { section: 'rack' });
  });

  it('liest den neuen Abschnitt `rack` vor alten flachen Schlüsseln', () => {
    readPluginSettings.mockReturnValue({ limOn: true, limCeiling: -3, rack: { limOn: true, limCeiling: -6 }, backendMain: { limOn: true } });
    render(<DspRack />);
    expect(setMasteringParams).toHaveBeenLastCalledWith(expect.objectContaining({ ceiling: 10 ** (-6 / 20) }));
  });
});
