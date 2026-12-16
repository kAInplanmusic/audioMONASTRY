// @vitest-environment jsdom
// TODO 3.5 / H1–H4: MasteringOverlay und BackendMainProcessorControls folgen dem Session-Stand
// live (Undo/Redo, anderer Halter) ohne Echo-Schreiben; keine wirkungslosen Frequenz-/Q-Regler;
// MAIN-OUT schreibt den masterMONK-Gain (`backendMain.gain`) statt die lokale Summe zu stellen.
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  write: vi.fn(),
  read: vi.fn((): unknown => null),
  engine: { updateMasterMe: vi.fn(), updateToneShiftEQ: vi.fn(), setMasterVolumeDb: vi.fn(), getLufsValue: () => 0 },
  masterGain: vi.fn(),
}));

vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me', onSessionState: () => () => {}, onPluginSettings: () => () => {} } }));
vi.mock('../src/utils/pluginSettings', () => ({
  readPluginSettings: m.read,
  writePluginSettings: m.write,
  flushPluginSettings: () => {},
}));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: m.engine }));
vi.mock('../src/components/DropTarget', () => ({ DropTarget: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock('../src/components/master/VisualEq', () => ({ VisualEq: () => null }));

import { emitPluginSettings } from '../src/utils/pluginSettingsEvents';
import { setMasterLevelWriter } from '../src/core/session/masterLevelSession';
import { MasteringOverlay } from '../src/components/MasteringOverlay';
import { BackendMainProcessorControls } from '../src/components/BackendMainProcessorControls';
import { MASTERING_PRESETS } from '../src/data/masteringPresets';
import { EQ_BANDS } from '../shared/eqBands';

setMasterLevelWriter({ deskMaster: () => {}, masterGain: (g) => m.masterGain(g) });
afterEach(() => { cleanup(); vi.clearAllMocks(); m.read.mockReturnValue(null); });

const goa = MASTERING_PRESETS.goa;
const stored = (gains: number[], extra: Record<string, unknown> = {}) => ({
  activePreset: 'goa', masterMe: goa.master_me,
  toneShift: { tilt_gain: 0, bands: gains.map((gain) => ({ freq: 123, q: 9, gain })) }, ...extra,
});

describe('MasteringOverlay', () => {
  it('nur Gain-Regler je Band (Frequenz/Güte aus den 12 SSOT-Bändern)', () => {
    m.read.mockReturnValue(stored(Array(12).fill(1)));
    render(<MasteringOverlay plugin="tone_shift_eq" />);
    expect(screen.queryAllByText(/^FREQ \(/)).toHaveLength(0);
    expect(screen.queryAllByText(/^Q \(/)).toHaveLength(0);
    expect(screen.getAllByText(/^GAIN \(/)).toHaveLength(12);
    // Gespeicherte fremde Frequenzen/Güten wirken nicht: Engine erhält die SSOT-Bänder.
    const bands = m.engine.updateToneShiftEQ.mock.calls[0][0].bands as { freq: number; q: number }[];
    expect(bands.map((b) => b.freq)).toEqual(EQ_BANDS.map((b) => b.freq));
    expect(bands.map((b) => b.q)).toEqual(EQ_BANDS.map((b) => b.q));
  });

  it('folgt dem Session-Stand live (Undo/Redo) und schreibt ihn nicht zurück', () => {
    m.read.mockReturnValue(stored(Array(12).fill(0)));
    render(<MasteringOverlay plugin="tone_shift_eq" />);
    m.write.mockClear(); m.engine.updateToneShiftEQ.mockClear();
    const next = stored([3, ...Array(11).fill(0)], { backendMain: { gain: 0.5 } });
    act(() => { emitPluginSettings('master', next); });
    expect(screen.getByText('GAIN (3.0 dB)')).toBeTruthy();
    expect(m.engine.updateToneShiftEQ).toHaveBeenCalledTimes(1);
    expect(m.write).not.toHaveBeenCalled();
    expect(screen.getByText(/-6\.0 dB/)).toBeTruthy();
  });

  it('MAIN-OUT schreibt den masterMONK-Gain in die Session, ohne lokale Summenwirkung', () => {
    render(<MasteringOverlay />);
    fireEvent.change(screen.getByLabelText('Main-Out-Pegel in dB'), { target: { value: '-6' } });
    expect(m.masterGain).toHaveBeenLastCalledWith(Math.pow(10, -6 / 20));
    expect(m.engine.setMasterVolumeDb).not.toHaveBeenCalled();
  });
});

describe('BackendMainProcessorControls', () => {
  it('übernimmt `backendMain` live aus der Session (Undo/Redo)', () => {
    m.read.mockReturnValue({ gain: 1 });
    render(<BackendMainProcessorControls pluginId="master" disabled={false} />);
    const input = screen.getByLabelText('master Main Summenpegel') as HTMLInputElement;
    expect(input.value).toBe('1');
    act(() => { emitPluginSettings('master', { backendMain: { gain: 0.25 } }); });
    expect(input.value).toBe('0.25');
    expect(m.write).not.toHaveBeenCalled();
  });
});
