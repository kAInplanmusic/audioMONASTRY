// @vitest-environment jsdom
// masterMONK-Rack: Anzeige aus dem fertigen Backend-Main, kein eigener Monitor-EQ, ehrliche Beschriftung.
import React from 'react';
import { act, cleanup, fireEvent, render, screen, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  settings: null as Record<string, unknown> | null, write: vi.fn(), waveform: new Set<(msg: unknown) => void>(),
  engine: { updateToneShiftEQ: vi.fn(), updateMasterMe: vi.fn(), getLufsValue: () => -70, readMeterValues: () => null, setMasterCompare: vi.fn(), setMonitorMasterLimiter: vi.fn(), setMonitorSourceDsp: vi.fn() },
}));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me', onSessionState: () => () => {}, onPluginSettings: () => () => {},
  subscribeDelegations: () => () => {}, getDelegations: (() => { const none = {}; return () => none; })(),
  onWaveformPeak: (cb: (msg: unknown) => void) => { m.waveform.add(cb); return () => m.waveform.delete(cb); } } }));
vi.mock('../src/utils/pluginSettings', () => ({ readPluginSettings: () => m.settings, writePluginSettings: m.write, isPluginSettingsHolder: () => true }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: m.engine }));
vi.mock('../src/plugins/canonicalPluginParameters', () => ({ setCanonicalPluginParameter: vi.fn() }));

import { MasterRack } from '../src/components/master/MasterRack';
import { useMonitorMasterLimiter, useMonitorSourceDsp } from '../src/hooks/useMonitorSendEffect';
import { emitLocalPluginWrite } from '../src/utils/pluginSettingsEvents';

const peak = (extra: Record<string, unknown>) => act(() => { m.waveform.forEach((cb) => cb({ type: 'waveform-peak', frame: 0, frames: 4800, sampleRate: 48000, peakL: 0.5, peakR: 0.5, rmsL: 0.1, rmsR: 0.1, clipped: 0, ...extra })); });
afterEach(() => { cleanup(); vi.clearAllMocks(); m.settings = null; });

describe('masterMONK-Rack', () => {
  it('zeigt Kompressor und Limiter des fertigen Main getrennt; ohne Messung keinen Ersatzwert', () => {
    render(<MasterRack />);
    expect(screen.getByTestId('master-reduction').textContent).toContain('keine Messung');
    peak({ compressorDb: 4.26, limiterDb: 1.5, makeupDb: 0 });
    expect(screen.getByTestId('master-reduction').textContent).toBe('Pegelreduktion Main: Kompressor 4.3 · Limiter 1.5 dB');
    peak({});
    expect(screen.getByTestId('master-reduction').textContent).toContain('Limiter aus');
  });

  it('fasst den Haupt-EQ (eqMONK) nicht an, weder beim Öffnen noch beim Presetwechsel', () => {
    render(<MasterRack />);
    fireEvent.change(screen.getByLabelText('Mastering-Preset'), { target: { value: 'goa' } });
    expect(m.engine.updateToneShiftEQ).not.toHaveBeenCalled();
    expect(m.write).toHaveBeenLastCalledWith('master', expect.objectContaining({ activePreset: 'goa' }));
  });

  it('Öffnen ohne gespeicherten Stand bleibt klanglich neutral; Input landet in der Session', () => {
    render(<MasterRack />);
    expect(m.write).toHaveBeenLastCalledWith('master', expect.objectContaining({ activePreset: 'neutral',
      masterMe: expect.objectContaining({ input_gain: 0, highpass_freq: 10, tilt_gain: 0, attack: 10, release: 50 }) }));
    expect(screen.queryByText(/ohne Wirkung/)).toBeNull();
  });

  it('„Lautheit angleichen“ landet in der Session, die Backend-Main und Monitor lesen', () => {
    render(<MasterRack />);
    fireEvent.click(screen.getByLabelText('Lautheit angleichen'));
    expect(m.write).toHaveBeenLastCalledWith('master', expect.objectContaining({ masterMe: expect.objectContaining({ loudness_follow: 1 }) }));
  });
});

describe('Monitor folgt „Lautheit angleichen“ des Backend-Main', () => {
  const locks = { master: { lockedBy: 'me', active: true } };
  it('übernimmt den gemeldeten Gain nur bei eingeschaltetem Angleichen', () => {
    m.settings = { masterMe: { target_loudness: -11, loudness_follow: 1 }, backendMain: { gain: 0.5 } };
    const { rerender } = renderHook(({ mode }) => useMonitorMasterLimiter(true, { master: mode }, locks), { initialProps: { mode: 'PRO' } });
    expect(m.engine.setMonitorMasterLimiter).toHaveBeenLastCalledWith(true, { gain: 0.5, loudnessTarget: -11 }, 0);
    peak({ makeupDb: 3.5 });
    expect(m.engine.setMonitorMasterLimiter).toHaveBeenLastCalledWith(true, { gain: 0.5, loudnessTarget: -11 }, 3.5);
    m.settings = { masterMe: { target_loudness: -11, loudness_follow: 0 }, backendMain: { gain: 0.5 } };
    rerender({ mode: 'OFF' });
    peak({ makeupDb: 3.4 });
    expect(m.engine.setMonitorMasterLimiter.mock.calls.at(-1)![2]).toBe(0);
  });
});

describe('dspMONK im eigenen Abhören', () => {
  it('der Halter hört eigene Änderungen sofort, ohne auf ein Server-Echo zu warten', () => {
    m.settings = { backendMain: { compOn: false } };
    renderHook(() => useMonitorSourceDsp(true, { dsp: 'PRO' }, { dsp: { lockedBy: 'me', active: true } }));
    m.settings = { backendMain: { compOn: true, compThreshold: -24 } };
    act(() => emitLocalPluginWrite('dsp'));
    expect(m.engine.setMonitorSourceDsp).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, params: { compOn: true, compThreshold: -24 } }));
  });
});
