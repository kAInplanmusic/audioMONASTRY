// @vitest-environment jsdom
/** recordMONK groß: dieselbe Aufnahme wie im Studio, nur in Fingergröße. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const { engine, lock, writes, ring } = vi.hoisted(() => {
  const ring = { channels: null as Float32Array[] | null };
  return {
    ring,
    lock: { active: true, lockedBy: 'u1' },
    writes: [] as Record<string, unknown>[],
    engine: {
      previewSample: vi.fn(), armStemCapture: vi.fn(() => true), stopStemCapture: vi.fn(() => null),
      readCaptureAudio: () => (ring.channels ? { channels: ring.channels, sampleRate: 8000, endFrame: 80_000 } : null),
      audibleTransportStart: () => null, transportStartSeconds: null, getBpm: () => 120, readMeterValues: () => null,
    },
  };
});
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: engine }));
vi.mock('../src/utils/pluginSettings', async (orig) => ({
  ...(await orig<typeof import('../src/utils/pluginSettings')>()),
  readPluginSettings: () => null,
  writePluginSettings: (_id: string, s: Record<string, unknown>) => { writes.push(s); },
}));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => ({ addSample: vi.fn(), getSampleById: () => undefined }) }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ state: 'PRO', lockStatus: lock, updateState: vi.fn() }) }));
vi.mock('../src/context/ModuleStateContext', () => ({ useModuleState: () => ({ moduleStates: {} }) }));
vi.mock('../src/context/AudioContext', () => ({ useAudio: () => ({ audioContext: null }) }));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/components/AudioActionMenuHost', () => ({ openAudioActionMenu: vi.fn() }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'u1', sendPluginSettings: vi.fn(), onSessionState: () => () => {}, onPluginSettings: () => () => {}, onConnectionState: (cb: (s: string) => void) => { cb('online'); return () => {}; } } }));

import { RecorderTerminal } from '../src/components/RecorderTerminal';
import { closeBigView, openBigView, setOwnBigViews } from '../src/hooks/useBigView';

const big = () => within(screen.getByRole('dialog', { name: 'recordMONK groß' }));
const pressed = (name: string) => big().getByRole('button', { name }).getAttribute('aria-pressed');

beforeEach(() => {
  writes.length = 0; lock.lockedBy = 'u1'; ring.channels = null; vi.clearAllMocks();
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:take', revokeObjectURL: () => {} }));
  setOwnBigViews(['record']); openBigView('record');
});
afterEach(() => { cleanup(); act(() => { closeBigView(); }); vi.unstubAllGlobals(); });

describe('recordMONK groß', () => {
  it('schreibt Quelle, Vorzähler und Punch in denselben Stand wie das Studio', () => {
    render(<RecorderTerminal />);
    fireEvent.change(big().getByLabelText('Aufnahmequelle'), { target: { value: 'DRUM_BUS' } });
    fireEvent.click(big().getByRole('button', { name: '2 Takte' }));
    fireEvent.click(big().getByRole('button', { name: 'Punch' }));
    expect(writes.at(-1)).toMatchObject({ inputSource: 'DRUM_BUS', countInBars: 2, takeLanes: { punch: { enabled: true } } });
    expect([pressed('2 Takte'), pressed('Punch')]).toEqual(['true', 'true']);
    act(() => { closeBigView(); });
    expect((screen.getByLabelText('Aufnahmequelle') as HTMLSelectElement).value).toBe('DRUM_BUS');
    expect((screen.getByLabelText('Punch-in/Punch-out aktiv') as HTMLInputElement).checked).toBe(true);
  });

  it('sagt im Kopf, warum eine Punch-Aufnahme nicht startet', () => {
    render(<RecorderTerminal />);
    fireEvent.click(big().getByRole('button', { name: 'Punch' }));
    fireEvent.click(big().getByRole('button', { name: 'Aufnahme starten' }));
    expect(big().getByText('Punch: Transport muss laufen.').className).toBe('bv-info');
  });

  it('übernimmt die letzten 60 Sekunden als Take und spielt ihn beim Berühren genau einmal', () => {
    ring.channels = [new Float32Array(16_000).fill(0.1), new Float32Array(16_000).fill(0.1)];
    render(<RecorderTerminal />);
    expect(big().getByText('Noch keine Aufnahme')).toBeTruthy();
    fireEvent.click(big().getByRole('button', { name: 'Letzte 60 Sekunden übernehmen' }));
    const take = big().getByRole('button', { name: 'Take 1 anhören' });
    fireEvent.pointerDown(take);
    fireEvent.click(take, { detail: 1 });
    expect(engine.previewSample).toHaveBeenCalledTimes(1);
    expect(engine.previewSample).toHaveBeenCalledWith('channel5', undefined, 'blob:take');
    fireEvent.click(take, { detail: 0 });
    expect(engine.previewSample).toHaveBeenCalledTimes(2);
  });

  it('startet und beendet die getrennte Aufnahme der Kanäle', () => {
    render(<RecorderTerminal />);
    fireEvent.click(big().getByRole('button', { name: 'Stems' }));
    expect(pressed('Stems')).toBe('true');
    fireEvent.click(big().getByRole('button', { name: 'Stems' }));
    expect(engine.stopStemCapture).toHaveBeenCalledTimes(1);
    expect(pressed('Stems')).toBe('false');
  });

  it('sperrt alles, wenn ein anderer das Plugin hält', () => {
    lock.lockedBy = 'u2';
    render(<RecorderTerminal />);
    const controls = [...big().getAllByRole('button').filter((b) => b.textContent !== '‹ Studio'), big().getByLabelText('Aufnahmequelle')];
    expect(controls.filter((c) => !(c as HTMLButtonElement).disabled)).toEqual([]);
  });
});
