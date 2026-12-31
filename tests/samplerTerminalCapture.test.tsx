// @vitest-environment jsdom
/**
 * UI-2026-11-06-003 (b): CAPTURE im syntisamplerMONK nimmt WIRKLICH auf.
 *
 * Vorher war `capture()` ein Fake: `setTimeout(600)` und „Pads 1–4 füllen“ —
 * ohne AudioEngine, ohne Abgriff, ohne Ziel-Pad. Hier wird geprüft:
 *  - `audioEngine.captureNow()` wird aufgerufen und das Ergebnis in das
 *    GEWÄHLTE Pad geschrieben (nicht in Pad 1–4),
 *  - die Aufnahme steht im Session-Stand des Pads und spielt von dort,
 *  - Bank A und Bank B haben getrennten Pad-Zustand,
 *  - ein leerer/fehlender Abgriff füllt KEIN Pad, sondern nennt den Grund.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { CaptureResult } from '../src/core/capture/captureSession';

const m = vi.hoisted(() => ({ addSample: vi.fn() }));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/utils/audioEngine', async () => ({ audioEngine: (await import('./syntiEngineFake')).engine }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me', delegationProof: () => null, sendPluginSettings: () => {} } }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => [] }));
vi.mock('../src/context/SampleContext', () => ({
  useSamples: () => ({
    samples: [], addSample: m.addSample, pendingSample: null, setPendingSample: vi.fn(),
    takeoverRequest: null, clearTakeoverRequest: vi.fn(),
  }),
}));
vi.mock('../src/utils/audioAnalyzer', () => ({ analyzeMusic: vi.fn(async () => null) }));

import { SamplerTerminal } from '../src/components/SamplerTerminal';
import { setPluginSettingsHolderCheck, writePluginSettings } from '../src/utils/pluginSettings';
import { applySyntiSettings, readSyntiSection } from '../src/utils/syntiSession';
import { engine, level, renderOut, resetEngine, sounds, tone } from './syntiEngineFake';

function captureResult(amplitude = 0.5): CaptureResult {
  const sampleRate = 48000;
  const frames = 4800;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = Math.sin((2 * Math.PI * 220 * i) / sampleRate) * amplitude;
    right[i] = left[i];
  }
  return {
    audio: { left, right, sampleRate, seconds: frames / sampleRate },
    bars: [], suggestedBarIndex: -1, bpm: 128, notes: [], drumHits: [], capturedAtSec: 0,
  };
}

/** Pad-Titel tragen den Füllstand: gefüllt = Sample-Name, leer = "LEER". */
const padButton = (n: number) => screen.getByRole('button', { name: new RegExp(`^Pad ${n}:`) });

beforeEach(() => {
  m.addSample.mockClear();
  setPluginSettingsHolderCheck(() => true);
  writePluginSettings('syntisampler', {}, { section: 'sampler' });
  resetEngine();
  engine.captureNow.mockResolvedValue(captureResult());
  globalThis.URL.createObjectURL = vi.fn().mockReturnValueOnce('blob://capture-1').mockReturnValueOnce('blob://capture-2') as unknown as typeof URL.createObjectURL;
  globalThis.URL.revokeObjectURL = vi.fn();
});

afterEach(() => cleanup());

describe('syntisamplerMONK · CAPTURE', () => {
  it('nimmt über den Audio-Abgriff auf und schreibt in das gewählte Pad', async () => {
    render(<SamplerTerminal />);
    // Pad 2 wählen, dann aufnehmen.
    fireEvent.click(padButton(2));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /CAPTURE/ })); });
    await act(async () => { await Promise.resolve(); });

    expect(engine.captureNow).toHaveBeenCalledTimes(1);
    const pad = readSyntiSection('sampler').pads.A[1];
    expect(pad).toMatchObject({ url: 'blob://capture-1', loop: true });
    // Auch in der Bibliothek, unter derselben Kennung (dort bekommt sie ihre Server-Adresse).
    expect(m.addSample).toHaveBeenCalledWith(expect.objectContaining({ id: pad.sampleId, url: 'blob://capture-1' }));
    // Und sie klingt.
    sounds.set('blob://capture-1', tone(220, 0.1));
    applySyntiSettings();
    engine.synti.setOwned(true);
    await act(async () => { await new Promise((r) => { setTimeout(r, 0); }); });
    await engine.synti.pad(1);
    expect(level(renderOut(0.1))).toBeGreaterThan(0.1);

    // Pad 2 ist gefüllt, Pad 1 NICHT (kein "Pads 1–4 füllen" mehr).
    expect(padButton(1).getAttribute('title') ?? '').toContain('LEER');
    expect(padButton(2).getAttribute('title') ?? '').not.toContain('LEER');
  });

  it('hält Bank A und Bank B getrennt (eigener Pad-Zustand, eigener Klang)', async () => {
    render(<SamplerTerminal />);
    fireEvent.click(padButton(1));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /CAPTURE/ })); });
    await act(async () => { await Promise.resolve(); });
    expect(readSyntiSection('sampler').pads.A[0].url).toBe('blob://capture-1');

    // Bank B: Pad 1 ist dort noch leer.
    fireEvent.click(screen.getByRole('button', { name: 'BANK B' }));
    expect(padButton(1).getAttribute('title') ?? '').toContain('LEER');

    fireEvent.click(padButton(1));
    engine.captureNow.mockResolvedValue(captureResult());
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /CAPTURE/ })); });
    await act(async () => { await Promise.resolve(); });

    const { pads } = readSyntiSection('sampler');
    expect(pads.B[0].url).toBe('blob://capture-2');
    // Bank A behält ihre eigene Aufnahme.
    expect(pads.A[0].url).toBe('blob://capture-1');
  });

  it('füllt bei fehlendem Abgriff kein Pad und nennt den Grund', async () => {
    engine.captureNow.mockResolvedValue({
      audio: null, audioUnavailable: 'not-running', bars: [], suggestedBarIndex: -1,
      bpm: 120, notes: [], drumHits: [], capturedAtSec: 0,
    } satisfies CaptureResult);
    render(<SamplerTerminal />);
    fireEvent.click(padButton(3));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /CAPTURE/ })); });
    await act(async () => { await Promise.resolve(); });

    expect(m.addSample).not.toHaveBeenCalled();
    expect(padButton(3).getAttribute('title') ?? '').toContain('LEER');
    expect(screen.getByRole('status').textContent ?? '').toMatch(/Main einmal starten/i);
  });
});
