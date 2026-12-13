import { describe, expect, it } from 'vitest';
import {
  WorkletWatchdog,
  WATCHDOG_REASON_CLIP,
  WATCHDOG_REASON_NAN,
  watchdogNoticeText,
} from '../src/core/audio/live/workletWatchdog';
import { V2SinkEngine } from '../src/core/audio/live/V2SinkEngine';

const SR = 48000;
const N = 128;
const block = (fill: number): Float32Array[] => [new Float32Array(N).fill(fill), new Float32Array(N).fill(fill)];

describe('WorkletWatchdog (TODO K1)', () => {
  it('normales Signal löst nie aus', () => {
    const wd = new WorkletWatchdog(8, SR, N);
    const b = block(0.5);
    for (let i = 0; i < 2000; i++) expect(wd.check(0, b, N)).toBe(false);
    expect(wd.takeReport()).toBe(-1);
  });

  it('NaN → sofort Bypass und genau eine Meldung', () => {
    const wd = new WorkletWatchdog(8, SR, N);
    const b = block(0.1);
    b[1][17] = Number.NaN;
    expect(wd.check(3, b, N)).toBe(true);
    expect(wd.isBypassed(3)).toBe(true);
    expect(wd.reasonOf(3)).toBe(WATCHDOG_REASON_NAN);
    expect(wd.check(3, block(0.1), N)).toBe(true); // bleibt im Bypass
    expect(wd.takeReport()).toBe(3);
    expect(wd.takeReport()).toBe(-1);
    wd.check(3, b, N);
    expect(wd.takeReport()).toBe(-1);
  });

  it('Infinity löst ebenfalls aus', () => {
    const wd = new WorkletWatchdog(8, SR, N);
    const b = block(0);
    b[0][0] = Number.POSITIVE_INFINITY;
    expect(wd.check(0, b, N)).toBe(true);
  });

  it('Dauer-Clipping (~200 ms) löst aus', () => {
    const wd = new WorkletWatchdog(8, SR, N);
    const b = block(1.2);
    let tripped = false;
    let blocks = 0;
    while (!tripped && blocks < 1000) { tripped = wd.check(1, b, N); blocks++; }
    expect(tripped).toBe(true);
    expect(blocks).toBe(wd.clipBlocks + 1);
    expect(wd.reasonOf(1)).toBe(WATCHDOG_REASON_CLIP);
    expect(wd.takeReport()).toBe(1);
    expect(wd.takeReport()).toBe(-1);
  });

  it('kurzes Clipping löst nicht aus', () => {
    const wd = new WorkletWatchdog(8, SR, N);
    const hot = block(-1);
    const ok = block(0.3);
    for (let r = 0; r < 50; r++) {
      for (let i = 0; i < wd.clipBlocks; i++) expect(wd.check(2, hot, N)).toBe(false);
      expect(wd.check(2, ok, N)).toBe(false);
    }
    expect(wd.takeReport()).toBe(-1);
  });

  it('reset hebt den Bypass nur explizit auf', () => {
    const wd = new WorkletWatchdog(8, SR, N);
    const b = block(0);
    b[0][5] = Number.NaN;
    wd.check(4, b, N);
    wd.reset(4);
    expect(wd.isBypassed(4)).toBe(false);
    expect(wd.check(4, block(0.2), N)).toBe(false);
  });

  it('Meldungstext nennt Quelle und Grund', () => {
    expect(watchdogNoticeText('channel2', 'clip')).toContain('channel2');
    expect(watchdogNoticeText('channel2', 'nan')).toContain('NaN');
  });
});

describe('V2SinkEngine mit Watchdog', () => {
  it('NaN-Quelle wird stummgeschaltet, Ausgang bleibt endlich, eine Meldung', () => {
    const engine = new V2SinkEngine(SR, N);
    const ctx = { sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: 0 };
    const bad = [new Float32Array(N).fill(Number.NaN)];
    for (let i = 0; i < 4; i++) {
      engine.setExternalSource('channel1', bad);
      const out = engine.render(ctx);
      for (const ch of out) for (const x of ch) expect(Number.isFinite(x)).toBe(true);
    }
    expect(engine.watchdog.isBypassed(0)).toBe(true);
    expect(engine.watchdog.takeReport()).toBe(0);
    expect(engine.watchdog.takeReport()).toBe(-1);
    engine.resetWatchdog('channel1');
    expect(engine.watchdog.isBypassed(0)).toBe(false);
  });
});
