// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { listeners, rtc } = vi.hoisted(() => {
  const listeners: Record<string, (m: unknown) => void> = {};
  const on = (name: string) => (fn: (m: unknown) => void) => { listeners[name] = fn; return () => { delete listeners[name]; }; };
  return { listeners, rtc: { onTakeoverAsk: on('ask'), onTakeoverResult: on('result'), onWaveformPeak: on('wave') } };
});
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: rtc }));

import { useBackendWaveform, useBackendWaveformFeed } from '../src/hooks/useBackendWaveform';
import { usePluginTakeover } from '../src/hooks/usePluginTakeover';

beforeEach(() => { vi.useFakeTimers({ now: 1_000_000 }); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

const counted = <T,>(hook: () => T) => {
  let renders = 0;
  const view = renderHook(() => { renders++; return hook(); });
  return { view, renders: () => renders };
};
const pass = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

describe('Ruhezustand zeichnet nichts neu', () => {
  it('Übernahme: ohne offene Frage kein Render, mit Frage läuft der Countdown', () => {
    const { view, renders } = counted(() => usePluginTakeover({ userId: 'ich' }));
    const before = renders();
    pass(10_000);
    expect(renders()).toBe(before);
    act(() => listeners.ask({ requestId: 'r', pluginId: 'eq', fromUserId: 'ich', toUserId: 'dj', deadline: Date.now() + 5000 }));
    expect(view.result.current.secondsLeft).toBe(5);
    pass(2_000);
    expect(view.result.current.secondsLeft).toBe(3);
    act(() => listeners.result({ pluginId: 'eq', fromUserId: 'ich', toUserId: 'dj', outcome: 'denied' }));
    const after = renders();
    pass(10_000);
    expect(renders()).toBe(after);
  });

  it('Main-Wellenform: nur neue Werte und Zustandswechsel zeichnen neu', () => {
    const { view, renders } = counted(() => useBackendWaveform());
    const before = renders();
    pass(5_000);
    expect(renders()).toBe(before);
    expect(view.result.current.state).toBe('missing');
    act(() => listeners.wave({ type: 'waveform-peak', peakL: 0.5, peakR: 0.5, rmsL: 0.1, rmsR: 0.1, frame: 0, frames: 960, sampleRate: 96000, clipped: 0 }));
    expect(view.result.current.state).toBe('live');
    pass(500);
    expect(view.result.current.state).toBe('stale');
    pass(200); // React rechnet nach einem Wechsel einmal nach.
    const stale = renders();
    pass(5_000);
    expect(renders()).toBe(stale);
  });

  it('Mastergraph: neue Pegelwerte zeichnen nicht neu, der Übersteuerungszähler schon', () => {
    const { view, renders } = counted(() => useBackendWaveformFeed());
    const wave = (peakL: number, clipped: number) => act(() => listeners.wave({ type: 'waveform-peak', peakL, peakR: 0.5, rmsL: 0.1, rmsR: 0.1, frame: 0, frames: 960, sampleRate: 96000, clipped }));
    wave(0.1, 0); wave(0.2, 0);
    const before = renders();
    wave(0.3, 0); wave(0.4, 0);
    expect([renders(), view.result.current.latest.current?.peakL, view.result.current.state]).toEqual([before, 0.4, 'live']);
    wave(0.4, 2);
    expect(view.result.current.clipped).toBe(2);
  });
});
