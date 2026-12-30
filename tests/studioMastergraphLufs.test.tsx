// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const meter = vi.hoisted(() => ({ value: null as null | Record<string, number> }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: {
  readMeterValues: () => meter.value, getTransportSeconds: () => 0, getLufsValue: () => -70,
} }));
vi.mock('../src/utils/pluginSettings', () => ({ readPluginSettings: () => null }));
vi.mock('../src/core/session/autoloadSong', () => ({ loadAutoloadSong: () => null }));
vi.mock('../src/core/session/projectTimeSignature', () => ({ readProjectTempoMap: () => [], readProjectTimeSignature: () => '4/4' }));
vi.mock('../src/components/EngineStatusBadge', () => ({ EngineStatusBadge: () => null }));
vi.mock('../src/components/am/CaptureControl', () => ({ CaptureControl: () => null }));
vi.mock('../src/hooks/useBackendWaveform', () => ({ useBackendWaveformFeed: () => ({ latest: { current: null }, state: 'missing', clipped: 0 }), waveformState: () => 'missing' }));

import { StudioMastergraph } from '../src/components/am/StudioMastergraph';

const shown = () => screen.getByText('LUFS M').parentElement!.querySelector('dd')!.textContent;
afterEach(cleanup);

describe('mastergraphMONK: LUFS M ohne Signal', () => {
  it('zeigt ohne Messwerte und bei Stille einen Strich statt 0.0 bzw. -70.0', () => {
    meter.value = null;
    render(<StudioMastergraph bpm={120} isPlaying={false} />);
    expect(shown()).toBe('—');
    cleanup();
    meter.value = { lufsM: -70, truePeakL: 0, truePeakR: 0 };
    render(<StudioMastergraph bpm={120} isPlaying={false} />);
    expect(shown()).toBe('—');
  });
  it('zeigt einen echten Messwert', () => {
    meter.value = { lufsM: -14.2, truePeakL: 0.5, truePeakR: 0.5 };
    render(<StudioMastergraph bpm={120} isPlaying={false} />);
    expect(shown()).toBe('-14.2');
  });
});
