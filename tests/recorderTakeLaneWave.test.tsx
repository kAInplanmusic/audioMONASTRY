// @vitest-environment jsdom
/**
 * TODO J2 · Take-Lanes in recordMONK: Wellenform je Take auf dem echten
 * Taktraster (Tempo-Map), Comp-Auswahl per Klick auf den Takt, nur Halter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const { lock, ctx, settings } = vi.hoisted(() => {
  const RATE = 8000;
  // Take 1: 8 s lang, erste Hälfte still; Take 2 fehlt noch in der Bibliothek.
  const pcm = new Float32Array(8 * RATE);
  pcm.fill(0.5, 4 * RATE);
  return {
    lock: { active: true, lockedBy: 'u1' },
    ctx: {
      sampleRate: RATE,
      decodeAudioData: vi.fn(async () => ({ sampleRate: RATE, duration: 8, length: pcm.length, numberOfChannels: 1, getChannelData: () => pcm })),
    },
    settings: {} as Record<string, unknown>,
  };
});

vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/context/SampleContext', () => ({
  useSamples: () => ({ addSample: vi.fn(), getSampleById: (id: string) => (id === 's1' ? { url: '/api/audio/s1.wav' } : undefined) }),
}));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ state: 'PRO', lockStatus: lock, updateState: () => undefined }) }));
vi.mock('../src/context/ModuleStateContext', () => ({ useModuleState: () => ({ moduleStates: {} }) }));
vi.mock('../src/context/AudioContext', () => ({ useAudio: () => ({ audioContext: ctx }) }));
vi.mock('../src/utils/WebRTCManager', () => ({
  webRTCManager: { userId: 'u1', sendPluginSettings: () => undefined, onSessionState: () => () => undefined, onPluginSettings: () => () => undefined },
}));
vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: { getBpm: () => 120, transportStartSeconds: null, readCaptureAudio: () => null, previewSample: () => undefined, readMeterValues: () => null },
}));
vi.mock('../src/utils/pluginSettings', async (orig) => ({
  ...(await orig<typeof import('../src/utils/pluginSettings')>()),
  readPluginSettings: (id: string) => settings[id] ?? null,
  writePluginSettings: (id: string, value: unknown) => { settings[id] = value; return true; },
}));
vi.mock('../src/core/session/projectTimeSignature', () => ({
  readProjectTimeSignature: () => '4/4',
  // Takt 3 und 4 mit halbem Tempo: doppelt so breit wie Takt 1 und 2.
  readProjectTempoMap: () => [{ bar: 3, bpm: 60, timeSig: '4/4' }],
}));
vi.mock('../src/components/MoaAssistant', () => ({ MoaAssistant: () => null }));
vi.mock('../src/components/AudioActionMenuHost', () => ({ openAudioActionMenu: () => undefined }));

import { RecorderTerminal } from '../src/components/RecorderTerminal';

const take = (n: number) => ({ id: `t${n}`, sampleId: `s${n}`, owner: 'u1', created: '2026-12-27T00:00:00Z', inBar: 1, outBar: 5 });

beforeEach(() => {
  lock.lockedBy = 'u1';
  ctx.decodeAudioData.mockClear();
  settings.record = { takeLanes: { punch: { enabled: false, inBar: 1, outBar: 5 }, lanes: [{ id: 'bars-1-5', inBar: 1, outBar: 5, takes: [take(1), take(2)], comp: ['t1', 't1', 't2', null] }] } };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(8))));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const cell = (t: number, bar: number) => screen.getByLabelText(`Take ${t} für Takt ${bar}`) as HTMLButtonElement;

describe('J2 Take-Lanes mit Wellenform', () => {
  it('zeichnet den Take im Maßstab der Lane und legt die Takte auf die Tempo-Map', async () => {
    const { container } = render(<RecorderTerminal />);
    await waitFor(() => expect(container.querySelectorAll('.am-lanewv svg path')).toHaveLength(1));
    // Bereich: 2 × 2 s + 2 × 4 s = 12 s; Take 8 s lang.
    const svg = container.querySelector('.am-lanewv svg') as SVGElement;
    expect(parseFloat(svg.style.width)).toBeCloseTo((8 / 12) * 100, 3);
    expect(parseFloat(cell(1, 1).style.width)).toBeCloseTo((2 / 12) * 100, 3);
    expect(parseFloat(cell(1, 4).style.left)).toBeCloseTo((8 / 12) * 100, 3);
    // Erste Hälfte still (Mindeststrich), zweite Hälfte Pegel 0,5.
    const tops = svg.querySelector('path')!.getAttribute('d')!.slice(1).split('L').map((p) => Number(p.split(',')[1]));
    const n = tops.length / 2;
    expect(tops[Math.floor(n * 0.25)]).toBeCloseTo(0.98, 2);
    expect(tops[Math.floor(n * 0.75)]).toBeCloseTo(0.5, 2);
    expect(ctx.decodeAudioData).toHaveBeenCalledTimes(1);
  });

  it('Klick wählt den Take je Takt, zweiter Klick setzt Stille; der Stand geht in die Session', async () => {
    render(<RecorderTerminal />);
    const comp = () => (settings.record as { takeLanes: { lanes: { comp: (string | null)[] }[] } }).takeLanes.lanes[0].comp;
    expect(cell(1, 1).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(cell(2, 1));
    await waitFor(() => expect(comp()).toEqual(['t2', 't1', 't2', null]));
    expect(cell(1, 1).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(cell(1, 2));
    await waitFor(() => expect(comp()).toEqual(['t2', null, 't2', null]));
  });

  it('je Schlag wählen; eine Lane mit eigenem Tempo folgt nicht der heutigen Tempo-Map', async () => {
    const rec = settings.record as { takeLanes: { lanes: Record<string, unknown>[] } };
    rec.takeLanes.lanes[0].tempo = [{ bar: 1, bpm: 120, timeSig: '4/4' }];
    render(<RecorderTerminal />);
    expect(parseFloat(cell(1, 4).style.width)).toBeCloseTo(25, 3);
    fireEvent.click(screen.getByLabelText('Comp je Schlag wählen'));
    const beat = screen.getByLabelText('Take 2 für Takt 1, Schlag 2') as HTMLButtonElement;
    expect(parseFloat(beat.style.left)).toBeCloseTo(6.25, 3);
    fireEvent.click(beat);
    await waitFor(() => expect((settings.record as typeof rec).takeLanes.lanes[0].comp).toEqual([['t1', 't2', 't1', 't1'], 't1', 't2', null]));
  });

  it('Nicht-Halter sieht die Wellenform, kann aber nichts wählen', async () => {
    lock.lockedBy = 'u2';
    const { container } = render(<RecorderTerminal />);
    await waitFor(() => expect(container.querySelector('.am-lanewv svg')).not.toBeNull());
    expect(cell(2, 1).disabled).toBe(true);
  });
});
