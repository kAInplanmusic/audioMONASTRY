// @vitest-environment jsdom
/** TODO 2.6 I2 · voiceMONK VOICE→MIDI: Tonhöhe, Takt-Eins als Nullpunkt, MIDI-Datei, Mikrofon frei. */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectPitch, VoiceMidiRecorder, VoiceNoteTracker } from '../src/core/voice/voiceMidiTake';

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  countIn: null as null | ((ev: Record<string, unknown>) => void),
  trigger: vi.fn(),
  addSample: vi.fn(),
  media: vi.fn(),
  cancelCountIn: vi.fn(),
}));
vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: {
    getBpm: () => 120,
    transportStartSeconds: null,
    triggerEvent: h.trigger,
    v2LiveSink: {
      getAudioContext: () => h.ctx,
      startCountIn: (_bars: number, cb: (ev: Record<string, unknown>) => void) => { h.countIn = cb; return true; },
      cancelCountIn: h.cancelCountIn,
    },
  },
}));
vi.mock('../src/utils/mediaDevices', () => ({ requestUserMedia: h.media }));
vi.mock('../src/context/SampleContext', () => ({ useSamples: () => ({ addSample: h.addSample }) }));
vi.mock('../src/context/AudioContext', () => ({ useAudio: () => ({ audioContext: null }) }));
vi.mock('../src/hooks/useAudioAI', () => ({ useAudioAI: () => ({ generateVoice: vi.fn() }) }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: true, lockedBy: 'me' } }) }));
vi.mock('../src/hooks/useAiRoleStatus', () => ({ useAiFunctionAvailability: () => ({ disabled: false, reason: null }), AiRoleBadge: () => null }));
vi.mock('../src/hooks/useLivePluginSettings', () => ({ useLivePluginSettings: () => undefined }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'me' } }));
vi.mock('../src/utils/pluginSettings', () => ({
  mergeKnown: (a: object) => a, readPluginSettings: () => ({ countInBars: 1 }), writePluginSettings: () => undefined,
}));

/** Stimme: Grundton schwächer als der erste Oberton. */
const sing = (hz: number, t: number): number =>
  0.12 * Math.sin(2 * Math.PI * hz * t) + 0.2 * Math.sin(4 * Math.PI * hz * t + 0.7) + 0.08 * Math.sin(6 * Math.PI * hz * t + 1.9);

class FakeContext {
  currentTime = 0;
  stopped = 0;
  readonly stream = { getTracks: () => [{ stop: () => { this.stopped++; } }] } as unknown as MediaStream;
  constructor(readonly sampleRate: number, private readonly voice: (t: number) => number) {}
  createMediaStreamSource() { return { connect: () => undefined, disconnect: () => undefined }; }
  createAnalyser() {
    return {
      fftSize: 2048,
      getFloatTimeDomainData: (b: Float32Array) => {
        for (let i = 0; i < b.length; i++) b[i] = this.voice(this.currentTime - (b.length - i) / this.sampleRate);
      },
    };
  }
  run(sec: number): void {
    for (let t = 0; t < sec; t += 0.015) { this.currentTime += 0.015; vi.advanceTimersByTime(15); }
  }
}
/** A3 bis 3 s, danach C4 bis 4 s, dann still. */
const melody = (t: number): number => (t < 1 || t >= 4 ? 0 : sing(t < 3 ? 220 : 261.63, t));

describe('detectPitch', () => {
  it.each([44_100, 48_000, 96_000, 192_000])('%i Hz: Grundton trotz starker Obertöne', (sr) => {
    for (const note of [45, 52, 57, 64, 69, 76, 81]) {
      const hz = 440 * 2 ** ((note - 69) / 12);
      const buf = Float32Array.from({ length: 2 ** Math.ceil(Math.log2(sr * 0.04)) }, (_, i) => sing(hz, i / sr));
      expect(detectPitch(buf, sr).note).toBe(note);
    }
  });
  it('Stille und Rauschen sind kein Ton', () => {
    expect(detectPitch(new Float32Array(2048), 48_000).note).toBeNull();
    let seed = 1;
    const noise = Float32Array.from({ length: 2048 }, () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; });
    expect(detectPitch(noise, 48_000).note).toBeNull();
  });
});

describe('VoiceNoteTracker', () => {
  it('einzelne Ausreißer trennen keine Note', () => {
    const t = new VoiceNoteTracker('channel6', 0);
    [60, 60, 60, 72, 60, 60, null, 60].forEach((note, i) => t.push(i * 0.02, { note, rms: 0.1 }));
    expect(t.finish(1).map((e) => [e.kind, e.note, e.time])).toEqual([['note-on', 60, 0], ['note-off', 60, 1]]);
  });
});

describe('Aufnahme', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); h.countIn = null; });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it('Noten beginnen ab der Eins, auch wenn deren Meldung spät ankommt', () => {
    const ctx = new FakeContext(48_000, melody);
    const rec = new VoiceMidiRecorder(ctx as unknown as AudioContext, ctx.stream);
    const heard: number[] = [];
    ctx.currentTime = 2.05; // Eins war bei 2.0
    rec.start('channel6', 2, (v) => heard.push(v));
    ctx.run(2.5);
    const take = rec.stop()!;
    expect(take.startSec).toBe(2);
    const on = take.events.filter((e) => e.kind === 'note-on');
    expect(on.map((e) => e.note)).toEqual([57, 60]);
    expect(Math.abs(on[1].time - 3)).toBeLessThan(0.03);
    expect(heard).toHaveLength(2);
    expect(ctx.stopped).toBe(1);
  });

  it('Firefox: nimmt der App-Kontext das Mikrofon nicht an, hört ein eigener Kontext in Geräterate mit', () => {
    const app = new FakeContext(96_000, melody);
    app.createMediaStreamSource = () => { throw new DOMException('different sample-rate', 'NotSupportedError'); };
    const close = vi.fn(async () => undefined);
    vi.stubGlobal('AudioContext', class {
      sampleRate = 44_100; close = close;
      createMediaStreamSource() { return { connect: () => undefined, disconnect: () => undefined }; }
      createAnalyser() {
        return { fftSize: 0, getFloatTimeDomainData: (b: Float32Array) => { for (let i = 0; i < b.length; i++) b[i] = melody(app.currentTime - (b.length - i) / 44_100); } };
      }
    });
    const rec = new VoiceMidiRecorder(app as unknown as AudioContext, app.stream);
    app.currentTime = 2;
    rec.start('channel6', 2, () => undefined);
    app.run(2.5);
    const on = rec.stop()!.events.filter((e) => e.kind === 'note-on');
    expect(on.map((e) => e.note)).toEqual([57, 60]);
    expect(Math.abs(on[1].time - 3)).toBeLessThan(0.03);
    expect(close).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const setup = async () => {
    const ctx = new FakeContext(48_000, melody);
    h.ctx = ctx;
    h.media.mockResolvedValue(ctx.stream);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x' }));
    const { VoiceGenTerminal } = await import('../src/components/VoiceGenTerminal');
    const view = render(<VoiceGenTerminal />);
    fireEvent.click(screen.getByText('VOICE→MIDI'));
    await flush();
    return { ctx, view };
  };

  it('Terminal: Vorzähler, je Note ein Anschlag, MIDI-Datei in der Bibliothek, Mikrofon frei', async () => {
    const { ctx } = await setup();
    expect(h.countIn).toBeTypeOf('function');
    ctx.currentTime = 2;
    act(() => h.countIn!({ state: 'done', frame: 96_000, timeSec: 2 }));
    act(() => ctx.run(2.5));
    fireEvent.click(screen.getByText('STOP REC'));
    expect(h.trigger).toHaveBeenCalledTimes(2);
    expect(h.trigger.mock.calls[0][0]).toBe('channel6');
    expect(h.addSample).toHaveBeenCalledTimes(1);
    expect(h.addSample.mock.calls[0][0].name).toMatch(/\.mid$/);
    expect(ctx.stopped).toBe(1);
    expect(screen.getByRole('status').textContent).toContain('2 Noten');
  });

  it('Abbruch beim Vorzählen und Schließen geben das Mikrofon frei', async () => {
    const a = await setup();
    fireEvent.click(screen.getByText('STOP REC'));
    expect(h.cancelCountIn).toHaveBeenCalled();
    expect(a.ctx.stopped).toBe(1);
    a.view.unmount();
    const b = await setup();
    act(() => h.countIn!({ state: 'done', frame: 0, timeSec: 0 }));
    b.view.unmount();
    expect(b.ctx.stopped).toBe(1);
    expect(h.addSample).not.toHaveBeenCalled();
  });

  it('ohne Mikrofonfreigabe: Hinweis statt Aufnahme', async () => {
    h.ctx = new FakeContext(48_000, melody);
    h.media.mockRejectedValue(new Error('denied'));
    const { VoiceGenTerminal } = await import('../src/components/VoiceGenTerminal');
    render(<VoiceGenTerminal />);
    fireEvent.click(screen.getByText('VOICE→MIDI'));
    await flush();
    expect(screen.getByRole('status').textContent).toContain('Mikrofon');
  });
});
