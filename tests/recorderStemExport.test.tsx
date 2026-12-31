// @vitest-environment jsdom
/**
 * TODO J5 · recordMONK „Stems exportieren": nur der Halter nimmt auf; das Paket
 * geht automatisch in die Bibliothek (Server), Download nur auf Klick.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { addSample, lock, engine, saved } = vi.hoisted(() => ({
  addSample: vi.fn(),
  lock: { active: true, lockedBy: 'u1' },
  engine: { armStemCapture: vi.fn(() => true), stopStemCapture: vi.fn() },
  saved: [] as string[],
}));

vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => ({ addSample, getSampleById: () => undefined }) }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ state: 'PRO', lockStatus: lock, updateState: () => undefined }) }));
vi.mock('../src/context/ModuleStateContext', () => ({ useModuleState: () => ({ moduleStates: {} }) }));
vi.mock('../src/context/AudioContext', () => ({ useAudio: () => ({ audioContext: null }) }));
vi.mock('../src/utils/WebRTCManager', () => ({
  webRTCManager: { userId: 'u1', sendPluginSettings: () => undefined, onSessionState: () => () => undefined, onPluginSettings: () => () => undefined },
}));
vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: { ...engine, previewSample: () => undefined, readMeterValues: () => null, readCaptureAudio: () => null },
}));
vi.mock('../src/utils/userExport', () => ({ downloadBlob: (_b: Blob, name: string) => { saved.push(name); } }));
vi.mock('../src/components/MoaAssistant', () => ({ MoaAssistant: () => null }));
vi.mock('../src/components/AudioActionMenuHost', () => ({ openAudioActionMenu: () => undefined }));

import { RecorderTerminal } from '../src/components/RecorderTerminal';

afterEach(() => {
  cleanup();
  addSample.mockReset();
  engine.armStemCapture.mockClear();
  engine.stopStemCapture.mockReset();
  lock.lockedBy = 'u1';
  saved.length = 0;
});

const tone = (v: number, n: number) => new Float32Array(n).fill(v);

describe('J5 recordMONK Stem-Export', () => {
  it('Nicht-Halter: kein Scharfschalten, kein Export', () => {
    lock.lockedBy = 'u2';
    render(<RecorderTerminal />);
    const arm = screen.getByText('Stem-Aufnahme starten') as HTMLButtonElement;
    expect(arm.disabled).toBe(true);
    fireEvent.click(arm);
    expect(engine.armStemCapture).not.toHaveBeenCalled();
    expect((screen.getByText('Stems exportieren') as HTMLButtonElement).disabled).toBe(true);
  });

  it('Halter: Aufnahme → Bibliothek automatisch, Download erst auf Klick', async () => {
    if (typeof URL.createObjectURL !== 'function') URL.createObjectURL = () => 'blob:x';
    const silent = (): [Float32Array, Float32Array] => [tone(0, 256), tone(0, 256)];
    const channels = Array.from({ length: 8 }, silent);
    channels[0] = [tone(0.5, 256), tone(0.5, 256)];
    channels[2] = [tone(0.25, 256), tone(0.25, 256)];
    engine.stopStemCapture.mockReturnValue({ startFrame: 4800, frames: 256, channels, full: false, sampleRate: 48000 });
    render(<RecorderTerminal />);
    fireEvent.click(screen.getByText('Stem-Aufnahme starten'));
    expect(engine.armStemCapture).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Stem-Aufnahme stoppen'));
    expect(addSample).toHaveBeenCalledTimes(2);
    expect(saved).toHaveLength(0);
    fireEvent.click(screen.getByText('Stems exportieren'));
    // 2 Stems + JSON (Tempo-Map) + MIDI (Tempo-Spur).
    await waitFor(() => expect(saved).toHaveLength(4));
    expect(saved.filter((n) => n.endsWith('.json'))).toHaveLength(1);
    expect(saved.filter((n) => n.endsWith('.mid'))).toHaveLength(1);
    saved.length = 0;
    fireEvent.click(screen.getByText('Stems als ZIP'));
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toMatch(/\.zip$/);
  });
});
