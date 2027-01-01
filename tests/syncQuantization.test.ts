// @vitest-environment node
/**
 * Verification: sample-accurate next-main-beat calculation for SYNC.
 *
 * planSyncTrigger returns the integer startSample the worklet must use.
 */
import { describe, expect, it } from 'vitest';
import { planSyncTrigger } from '../src/core/audio/live/syncTrigger';

const SAMPLE_RATE = 48000;

describe('SYNC sample-accurate next bar', () => {
  it('lands exactly on the next bar boundary in samples', () => {
    const plan = planSyncTrigger(8, SAMPLE_RATE, 120);
    expect(plan.startSample).toBe(Math.round(0.5 * SAMPLE_RATE)); // 24000
    expect(plan.delaySec).toBeCloseTo(0.5, 6);
  });

  it('zero offset when already on the boundary is a full bar', () => {
    const plan = planSyncTrigger(0, SAMPLE_RATE, 120);
    expect(plan.startSample).toBe(Math.round(1 * SAMPLE_RATE)); // 1 s at 120 BPM
  });

  it('respects tempo change for sample count', () => {
    const plan = planSyncTrigger(8, SAMPLE_RATE, 240);
    expect(plan.startSample).toBe(Math.round(0.25 * SAMPLE_RATE));
  });
});
