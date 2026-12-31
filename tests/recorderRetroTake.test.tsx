// @vitest-environment jsdom
/**
 * TODO J3 / I2 · recordMONK: „Letzte 60 s übernehmen" aus dem Capture-Ring
 * (bitgleich, nur Halter) und Count-in-Trimmung auf den Frame der Eins.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { initCaptureHeader, readCaptureRing, writeCaptureBlock, CAPTURE_HEADER_LENGTH } from '../src/core/capture/captureRing';
import { buildRetroTake, countInTrimFrames, retroTakeWav, RETRO_TAKE_SECONDS, trimLeadingFrames } from '../src/core/capture/retroTake';
import { parseWav } from '../src/utils/recordingDownload';

const RATE = 8000;
const { addSample, lock, ring } = vi.hoisted(() => ({
  addSample: vi.fn(),
  lock: { active: true, lockedBy: 'u1' },
  ring: { channels: null as [Float32Array, Float32Array] | null },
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
  audioEngine: {
    readCaptureAudio: () => (ring.channels ? { channels: ring.channels, sampleRate: RATE, endFrame: 100 * RATE } : null),
    captureEventsBetween: (from: number, to: number) => [{ time: 99, kind: 'note-on', track: 'channel5', note: 60, velocity: 1 }, { time: 10, kind: 'note-on', track: 'channel5', note: 61, velocity: 1 }].filter((e) => e.time >= from && e.time <= to),
    transportStartSeconds: null,
    getBpm: () => 120,
    previewSample: () => undefined,
    readMeterValues: () => null,
  },
}));
vi.mock('../src/components/MoaAssistant', () => ({ MoaAssistant: () => null }));
vi.mock('../src/components/AudioActionMenuHost', () => ({ openAudioActionMenu: () => undefined }));

import { RecorderTerminal } from '../src/components/RecorderTerminal';

/** 61-s-Ring über den echten Schreibpfad füllen (mehr als voll → Umlauf). */
function filledRing() {
  const cap = (RETRO_TAKE_SECONDS + 1) * RATE;
  const l = new Float32Array(cap);
  const r = new Float32Array(cap);
  const header = new Int32Array(new SharedArrayBuffer(CAPTURE_HEADER_LENGTH * 4));
  initCaptureHeader(header, cap, RATE);
  const block = 128;
  const bl = new Float32Array(block);
  const br = new Float32Array(block);
  let t = 0;
  while (t < cap + 5 * RATE) {
    for (let i = 0; i < block; i++) { bl[i] = Math.sin((t + i) * 0.013) * 0.7 + 1e-7 * (t + i); br[i] = -bl[i] * 0.5; }
    writeCaptureBlock(l, r, header, bl, br, block);
    t += block;
  }
  return { l, r, header, total: t };
}

afterEach(() => { cleanup(); addSample.mockReset(); lock.lockedBy = 'u1'; ring.channels = null; });

describe('J3 rückwirkender Take', () => {
  it('liefert genau 60 s Ring-PCM, bitgleich im 32f-WAV', async () => {
    const { l, r, header, total } = filledRing();
    const exact = (sec: number) => readCaptureRing(l, r, header, sec, RATE);
    const take = buildRetroTake(exact, RATE)!;
    expect(take.frames).toBe(RETRO_TAKE_SECONDS * RATE);
    expect(take.complete).toBe(true);
    const wav = parseWav(await retroTakeWav(take).arrayBuffer())!;
    expect(wav.format).toBe('float32');
    expect(wav.sampleRate).toBe(RATE);
    const ref = exact(RETRO_TAKE_SECONDS);
    // Referenz: das zuletzt geschriebene Sample ist (total−1).
    const last = total - 1;
    expect(ref[0][ref[0].length - 1]).toBe(Math.fround(Math.sin(last * 0.013) * 0.7 + 1e-7 * last));
    expect(Buffer.from(wav.channels[0].buffer).equals(Buffer.from(ref[0].buffer))).toBe(true);
    expect(Buffer.from(wav.channels[1].buffer).equals(Buffer.from(ref[1].buffer))).toBe(true);
  });

  it('Button: Halter übernimmt Take in die Bibliothek (Server)', async () => {
    Object.assign(URL, { createObjectURL: () => 'blob:local/retro', revokeObjectURL: () => undefined });
    const n = RETRO_TAKE_SECONDS * RATE;
    ring.channels = [new Float32Array(n).fill(0.25), new Float32Array(n).fill(-0.25)];
    render(<RecorderTerminal />);
    fireEvent.click(screen.getByText('Letzte 60 s übernehmen'));
    // J3: Audio-Take + SMF der letzten 16 Takte Eingaben, beide in die Bibliothek (Server).
    await waitFor(() => expect(addSample).toHaveBeenCalledTimes(2));
    const s = (addSample.mock.calls[0] as unknown as [{ id: string; name: string }])[0];
    expect(s.id).toMatch(/^retro-\d+$/);
    expect(s.name).toMatch(/^Retro_Take_.*\.wav$/);
    const m = (addSample.mock.calls[1] as unknown as [{ id: string; name: string; type: string }])[0];
    expect(m.id).toMatch(/^retro-\d+-midi$/);
    expect(m.name).toMatch(/^Retro_Take_.*\.mid$/);
    expect(screen.getByText(`Übernommen: ${n} Frames. · MIDI 1 Noten`)).toBeTruthy();
  });

  it('Nicht-Halter: Button gesperrt, nichts übernommen', () => {
    lock.lockedBy = 'u2';
    ring.channels = [new Float32Array(10), new Float32Array(10)];
    render(<RecorderTerminal />);
    const btn = screen.getByText('Letzte 60 s übernehmen') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(addSample).not.toHaveBeenCalled();
  });
});

describe('I2 Count-in-Trimmung', () => {
  it('Offset = Eins − Startframe, umgerechnet auf die Take-Rate', () => {
    expect(countInTrimFrames(96000 + 4800, 96000, 48000)).toBe(4800);
    expect(countInTrimFrames(48000 + 4800, 48000, 48000, 96000)).toBe(9600);
    expect(countInTrimFrames(100, 200, 48000)).toBe(0);
    expect(countInTrimFrames(Number.NaN, 0, 48000)).toBe(0);
  });
  it('kürzt vorne exakt', () => {
    const ch = Float32Array.from([0, 1, 2, 3, 4]);
    const [t] = trimLeadingFrames([ch], 2);
    expect(Array.from(t)).toEqual([2, 3, 4]);
    expect(trimLeadingFrames([ch], 99)[0].length).toBe(0);
  });
});
