import { afterEach, describe, expect, it } from 'vitest';
import { formatRenderLoad, renderLoadStatus, startRenderLoadProbe } from '../src/core/audio/renderLoadProbe';

let stop: (() => void) | null = null;
afterEach(() => { stop?.(); stop = null; });
const timers = () => { let fn: (() => void) | null = null; return { deps: { setInterval: (f: () => void) => { fn = f; return 1; }, clearInterval: () => { fn = null; } }, tick: () => fn?.() }; };

describe('K1 Render-Last (Host-Proxy)', () => {
  it('nutzt renderCapacity, wenn vorhanden', () => {
    let listener: ((e: { averageLoad: number; peakLoad: number; underrunRatio: number }) => void) | null = null; let started = false;
    stop = startRenderLoadProbe({ sampleRate: 48000, renderCapacity: { start: () => { started = true; }, stop: () => { started = false; }, addEventListener: (_t, l) => { listener = l; }, removeEventListener: () => { listener = null; } } });
    expect(started).toBe(true);
    listener!({ averageLoad: 0.42, peakLoad: 0.9, underrunRatio: 0 });
    const s = renderLoadStatus(); expect(s.source).toBe('renderCapacity'); expect(s.averageLoad).toBe(0.42);
    const f = formatRenderLoad(s); expect(f.value).toBe('42 % (Spitze 90 %)'); expect(f.ok).toBe(true); expect(f.title).toContain('renderCapacity');
    stop(); stop = null; expect(started).toBe(false); expect(renderLoadStatus().source).toBe('none');
  });
  it('zählt verspätete Quanten über getOutputTimestamp', () => {
    const t = timers(); let ctxTime = 0, perf = 0;
    stop = startRenderLoadProbe({ sampleRate: 48000, getOutputTimestamp: () => ({ contextTime: ctxTime, performanceTime: perf }) }, t.deps);
    t.tick(); ctxTime += 0.25; perf += 250; t.tick();
    expect(renderLoadStatus().lateQuanta).toBe(0);
    ctxTime += 0.24; perf += 250; t.tick(); // 10 ms Rückstand ≈ 3,75 Quanten
    expect(renderLoadStatus().lateQuanta).toBe(4);
    ctxTime += 0; perf += 250; t.tick(); // suspended: kein Overload
    expect(renderLoadStatus().lateQuanta).toBe(4);
    expect(formatRenderLoad(renderLoadStatus()).title).toContain('getOutputTimestamp');
  });
  it('meldet „nicht verfügbar“ ohne Quelle', () => {
    stop = startRenderLoadProbe({ sampleRate: 48000 });
    expect(renderLoadStatus().source).toBe('none');
    expect(formatRenderLoad(renderLoadStatus()).value).toBe('nicht verfügbar');
  });
});
