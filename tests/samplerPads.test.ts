import { describe, expect, it } from 'vitest';
import {
  PAD_COUNT, SAMPLER_BANKS, emptyPad, emptyPadsByBank, firstFreePad, padsFromSettings, sanitizePad, spreadSlices, updateBankPad,
} from '../src/core/sampler/samplerPads';
import { samplerSlot } from '../src/core/instrument/synti/settings';
import { captureToClip } from '../src/core/sampler/samplerCapture';
import type { CaptureResult } from '../src/core/capture/captureSession';

/**
 * Pads des Samplers: Zustand je Bank, gültige Ausschnitte und Schleifen,
 * Slices auf Pads. Jedes Pad hat einen eigenen Platz im Klangerzeuger; früher
 * teilten sich mehrere Pads einen Track und überschrieben sich gegenseitig.
 */
describe('Pads je Bank', () => {
  it('hat 16 Pads je Bank und zwei Bänke, jedes mit eigenem Platz im Klangerzeuger', () => {
    expect(SAMPLER_BANKS).toEqual(['A', 'B']);
    const pads = emptyPadsByBank(), slots = new Set<number>();
    for (const bank of SAMPLER_BANKS) {
      expect(pads[bank]).toHaveLength(PAD_COUNT);
      for (let i = 0; i < PAD_COUNT; i++) slots.add(samplerSlot(bank, i));
    }
    expect(slots.size).toBe(32);
    expect(Math.max(...slots)).toBeLessThan(32);
  });

  it('ein Schreibzugriff auf Bank A lässt Bank B unverändert', () => {
    const base = emptyPadsByBank();
    const next = updateBankPad(base, 'A', 0, { url: 'blob:x', name: 'CAP A1' });
    expect(next.A[0]).toMatchObject({ url: 'blob:x', name: 'CAP A1' });
    expect(next.B).toBe(base.B);
    expect(next.A[1]).toBe(base.A[1]);
    expect(base.A[0].url).toBeUndefined();
  });

  it('findet das erste freie Pad einer Bank, -1 wenn alle belegt sind', () => {
    const full = { ...emptyPad(0), url: 'blob:x' };
    expect(firstFreePad([full, emptyPad(1)])).toBe(1);
    expect(firstFreePad([full])).toBe(-1);
    expect(firstFreePad([])).toBe(-1);
  });

  it('Stand kommt mit Klang und Ausschnitt zurück; das alte Ein-Array gilt als Bank A', () => {
    const state = emptyPadsByBank();
    state.A[2] = { ...state.A[2], url: '/s/1', start: 0.25, end: 0.5, loop: true, loopStart: 0.3, loopEnd: 0.4, pitch: -5 };
    state.B[4] = { ...state.B[4], url: '/s/2', reverse: true };
    expect(padsFromSettings(JSON.parse(JSON.stringify(state)))).toEqual(state);
    const legacy = padsFromSettings([{ loop: true, pitch: 3 }]);
    expect(legacy.A[0]).toMatchObject({ loop: true, pitch: 3 });
    expect(legacy.B[0]).toEqual(emptyPad(0));
    expect(padsFromSettings('kaputt')).toEqual(emptyPadsByBank());
  });

  it('hält die Schleife immer im Ausschnitt und fängt kaputte Werte ab', () => {
    const p = sanitizePad({ start: 0.5, end: 0.6, loopStart: 0.1, loopEnd: 0.9, pitch: 99, level: Number.NaN, pan: -7, cross: 1e9 }, 0);
    expect(p).toMatchObject({ start: 0.5, end: 0.6, loopStart: 0.5, loopEnd: 0.6, pitch: 24, level: 0.9, pan: -1, cross: 200 });
    const q = sanitizePad({ start: 0.9, end: 0.1 }, 0);
    expect(q.end).toBeGreaterThan(q.start);
  });

  it('SLICE belegt dieses und die folgenden Pads und läuft nicht über Pad 16 hinaus', () => {
    const state = updateBankPad(emptyPadsByBank(), 'A', 14, { url: 'blob:x', name: 'Break', reverse: true });
    const next = spreadSlices(state, 'A', 14, [0, 0.25, 0.5, 0.75, 1]);
    expect(next.A[14]).toMatchObject({ name: 'Break · 1', start: 0, end: 0.25, loopStart: 0, loopEnd: 0.25, reverse: true });
    expect(next.A[15]).toMatchObject({ name: 'Break · 2', start: 0.25, end: 0.5, url: 'blob:x' });
    expect(next.A).toHaveLength(16);
    expect(next.A[13]).toBe(state.A[13]);
    // Ohne Klang gibt es nichts zu schneiden.
    expect(spreadSlices(state, 'A', 0, [0, 0.5, 1])).toBe(state);
  });
});

describe('captureToClip – echter Abgriff statt setTimeout', () => {
  const audioResult = (amplitude = 0.5): Pick<CaptureResult, 'audio' | 'audioUnavailable'> => {
    const sampleRate = 48000;
    const frames = 2400;
    const left = new Float32Array(frames);
    const right = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      left[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * amplitude;
      right[i] = left[i];
    }
    return { audio: { left, right, sampleRate, seconds: frames / sampleRate } };
  };

  it('erzeugt ein WAV aus dem Capture-Ergebnis (Länge > 0)', () => {
    const out = captureToClip(audioResult());
    expect(out.ok).toBe(true);
    if (!('clip' in out)) return;
    expect(out.clip.seconds).toBeGreaterThan(0.01);
    expect(out.clip.blob.size).toBeGreaterThan(44);
    expect(out.clip.blob.type).toBe('audio/wav');
  });

  it('nennt den Grund, wenn kein Abgriff läuft oder nichts zu hören ist', () => {
    const unsupported = captureToClip({ audio: null, audioUnavailable: 'unsupported' });
    expect(unsupported.ok).toBe(false);
    if ('reason' in unsupported) expect(unsupported.reason).toMatch(/SharedArrayBuffer|nicht verfügbar/i);

    const notRunning = captureToClip({ audio: null, audioUnavailable: 'not-running' });
    expect(notRunning.ok).toBe(false);
    if ('reason' in notRunning) expect(notRunning.reason).toMatch(/Main einmal starten/i);

    const silent = captureToClip(audioResult(0));
    expect(silent.ok).toBe(false);
    if ('reason' in silent) expect(silent.reason).toMatch(/still|nichts/i);
  });
});
