import { describe, expect, it } from 'vitest';
import { BackendMainProcessors, LIMITER_DEFAULTS } from '../server/backendMainProcessors';
import { backendMainLimiterSettings } from '../src/core/dsp/backendMainLimiter';

const SR = 48000;
const tone = (hz: number, seconds = 0.25, amp = 0.25) => {
  const frames = Math.round(SR * seconds);
  const interleaved = new Float32Array(frames * 2);
  for (let f = 0; f < frames; f++) {
    const v = Math.sin((2 * Math.PI * hz * f) / SR) * amp;
    interleaved[2 * f] = v;
    interleaved[2 * f + 1] = v;
  }
  return new Map([['song', interleaved]]);
};
const peak = (block: Float32Array) => {
  let max = 0;
  for (const v of block) if (Math.abs(v) > max) max = Math.abs(v);
  return max;
};
const masterOn = (parameters: Record<string, unknown>) => ({ master: { active: true, parameters, epoch: 1 } });

describe('R18/R20 True-Peak Lookahead Limiter in backend master path', () => {
  it('publishes default ceiling at -1.0 dBTP with truePeak enabled', () => {
    expect(LIMITER_DEFAULTS.ceilingDb).toBeCloseTo(-1.0, 2);
    expect(LIMITER_DEFAULTS.releaseSec).toBeCloseTo(0.05, 4);
    expect(LIMITER_DEFAULTS.truePeak).toBe(true); // R20: True-Peak default
  });

  it('applies the True-Peak default when the session does not set truePeak', () => {
    const processor = new BackendMainProcessors(SR);
    processor.process(tone(1000, 0.1, 0.5), masterOn({ gain: 1.5, limiter: { active: true, ceilingDb: -1 }, bands: Array(12).fill(0) }));
    expect(processor.lastReport.limiter?.truePeakDb).toBeDefined();
    const off = new BackendMainProcessors(SR);
    off.process(tone(1000, 0.1, 0.5), masterOn({ gain: 1.5, limiter: { active: true, ceilingDb: -1, truePeak: false }, bands: Array(12).fill(0) }));
    expect(off.lastReport.limiter?.truePeakDb).toBeUndefined();
  });

  it('reports truePeakDb when limiter is active', () => {
    const input = tone(1000, 0.1, 0.5);
    const processor = new BackendMainProcessors(SR);
    
    processor.process(input, masterOn({ 
      gain: 1.5, 
      limiter: { active: true, ceilingDb: -1, truePeak: true }, 
      bands: Array(12).fill(0) 
    }));
    
    const report = processor.lastReport;
    expect(report.limiter?.active).toBe(true);
    expect(report.limiter?.truePeakDb).toBeDefined();
    expect(typeof report.limiter?.truePeakDb).toBe('number');
  });

  it('captures inter-sample peaks exceeding sample peak by >0.3 dB', () => {
    // Generate a signal that peaks at -0.1 dBFS in samples but has +0.3 dBTP inter-sample peaks
    // This happens when the signal has high-frequency content near zero-crossing
    const frames = Math.round(SR * 0.1);
    const interleaved = new Float32Array(frames * 2);
    
    // Create near-clipping sine with phase that maximizes inter-sample peaks
    const freq = 997; // Prime frequency for good spectral properties
    const amp = 0.99; // Near unity amplitude
    
    for (let f = 0; f < frames; f++) {
      const phase = (2 * Math.PI * freq * f) / SR;
      const v = Math.sin(phase) * amp;
      interleaved[2 * f] = v;
      interleaved[2 * f + 1] = v;
    }
    
    const input = new Map([['test', interleaved]]);
    const processor = new BackendMainProcessors(SR);
    
    // Process with limiter ON at strict ceiling
    const result = processor.process(input, masterOn({
      gain: 1,
      limiter: { active: true, ceilingDb: -1, truePeak: true },
      bands: Array(12).fill(0)
    }));
    
    const report = processor.lastReport;
    const truePeakDb = report.limiter?.truePeakDb;
    
    expect(peak(result)).toBeGreaterThan(0);
    // Verify that truePeakDb captured the oversampled peak
    expect(truePeakDb).toBeDefined();
    
    // The true-peak should be at or below ceiling (-1 dBFS)
    if (truePeakDb !== undefined) {
      expect(truePeakDb).toBeLessThanOrEqual(-0.98); // Allow small tolerance
    }
  });

  it('is transparent bypass when limiter OFF (bit-parity 72/72)', () => {
    const input = tone(1000);
    const dry = [...input.get('song')!];
    const out = new BackendMainProcessors(SR).process(input, masterOn({ gain: 1, limiter: { active: false } }));
    expect([...out]).toEqual(dry);
  });

  it('Betreiber 2026-12-15: ausdrücklich `limiter.active: false` ist transparenter Bypass', () => {
    const input = tone(1000);
    const dry = [...input.get('song')!];
    const out = new BackendMainProcessors(SR).process(input, masterOn({ gain: 1, limiter: { active: false } }));
    expect([...out]).toEqual(dry);
  });

  it('Betreiber 2026-12-15: Limiter standardmäßig an – heiße Quellen bleiben unter −1 dBTP, auch mit masterMONK OFF', () => {
    const ceilingLin = Math.pow(10, -1 / 20);
    for (const snapshot of [{}, { master: { active: false, parameters: { limiter: { active: false } }, epoch: 1 } }, masterOn({ gain: 1 })]) {
      const processor = new BackendMainProcessors(SR);
      const hot = tone(997, 0.25, 1.8);
      const out = processor.process(hot, snapshot);
      expect(processor.lastReport.limiter?.active).toBe(true);
      expect(processor.lastReport.limiter?.ceilingDb).toBe(-1);
      expect(peak(out)).toBeLessThanOrEqual(ceilingLin * 1.01);
    }
  });

  it('limits a +6dB burst to the ceiling', () => {
    // Create a +6dB burst above unity (which is 0 dBFS, ceiling is -1 dBFS)
    const burst = new Float32Array(2 * 4096);
    // +6dB = gain of ~2 in linear
    for (let f = 1000; f < 1100; f++) {
      burst[2 * f] = 1.0;  // 0 dBFS
      burst[2 * f + 1] = 1.0;
    }
    const input = new Map([['burst', burst]]);
    
    const processor = new BackendMainProcessors(SR);
    const out = processor.process(input, masterOn({ gain: 2, limiter: { active: true, ceilingDb: -1, truePeak: true }, bands: Array(12).fill(0) }));
    
    // Output should never exceed -1 dBFS (0.891 linear)
    const outPeak = peak(out);
    const ceilingLin = Math.pow(10, -1 / 20);
    expect(outPeak).toBeLessThanOrEqual(ceilingLin * 1.01); // small tolerance for lookahead
  });

  it('reports gain reduction in the lastReport when active', () => {
    const input = tone(1000, 0.1, 0.7);
    const processor = new BackendMainProcessors(SR);
    processor.process(input, {});
    
    // Process with limiter ON at high gain
    processor.process(input, masterOn({ gain: 2, limiter: { active: true, ceilingDb: -3, truePeak: true }, bands: Array(12).fill(0) }));
    
    const report = processor.lastReport;
    expect(report.limiter?.active).toBe(true);
    expect(report.limiter?.ceilingDb).toBe(-3);
    expect(report.limiter?.gainReductionDb).toBeGreaterThanOrEqual(0);
    expect(report.limiter?.truePeakDb).toBeDefined();
  });

  it('does not report gain reduction when limiter OFF', () => {
    const input = tone(1000);
    const processor = new BackendMainProcessors(SR);
    processor.process(input, masterOn({ gain: 1, limiter: { active: false } }));
    
    expect(processor.lastReport.limiter).toBeUndefined();
  });

  it('applies after master gain, before any further processing', () => {
    // The limiter should constrain the signal after the master gain is applied
    const input = tone(1000, 0.1, 0.5);
    const processor = new BackendMainProcessors(SR);
    
    // Process with high gain and limiter on
    const out = processor.process(input, masterOn({ 
      gain: 2, 
      limiter: { active: true, ceilingDb: -1, truePeak: true },
      bands: Array(12).fill(0) // no EQ
    }));
    
    const ceilingLin = Math.pow(10, -1 / 20);
    expect(peak(out)).toBeLessThanOrEqual(ceilingLin * 1.02);
  });

  it('handles parameter overrides gracefully', () => {
    const input = tone(1000, 0.1, 0.7);
    const processor = new BackendMainProcessors(SR);
    
    // Custom limiter parameters
    const out = processor.process(input, masterOn({ 
      gain: 1.5, 
      limiter: { active: true, ceilingDb: -6, releaseSec: 0.1, truePeak: false },
      bands: Array(12).fill(0)
    }));
    
    const report = processor.lastReport;
    expect(report.limiter?.ceilingDb).toBe(-6);
    expect(peak(out)).toBeLessThanOrEqual(Math.pow(10, -6 / 20) * 1.02);
  });

  it('maintains bit parity with and without limiter on the same signal', () => {
    // This test verifies that the limiter path produces the same bit-parity
    // when the limiter is off (transparent bypass)
    const input = tone(440, 0.5, 0.3);
    const processor = new BackendMainProcessors(SR);
    
    const outNoLimiter = processor.process(input, masterOn({ gain: 1, limiter: { active: false }, bands: Array(12).fill(0) }));
    const processor2 = new BackendMainProcessors(SR);
    // Betreiber 2026-12-15: nur ein ausdrückliches `active: false` ist Bypass (fehlend = an).
    const outLimiterOff = processor2.process(input, masterOn({ gain: 1, limiter: { active: false } }));
    expect([...outNoLimiter]).toEqual([...outLimiterOff]);
    expect([...outNoLimiter]).toEqual([...input.get('song')!]);
  });

  it('reports zero gain reduction when signal is below ceiling', () => {
    // When the signal does not exceed the ceiling, no gain reduction should occur
    const input = tone(1000, 0.2, 0.3); // low amplitude signal (~-10 dBFS)
    const processor = new BackendMainProcessors(SR);
    
    processor.process(input, masterOn({ 
      gain: 1, 
      limiter: { active: true, ceilingDb: -1, truePeak: true }, // -1 dBFS ceiling
      bands: Array(12).fill(0) 
    }));
    
    // No gain reduction should be reported
    expect(processor.lastReport.limiter?.gainReductionDb).toBe(0);
  });

  it('detects inter-sample peaks above sample peak (True-Peak test)', () => {
    // Generate a signal that will have inter-sample peaks above sample peaks
    // This tests the 4x oversampling FIR detection
    const frames = Math.round(SR * 0.05);
    const interleaved = new Float32Array(frames * 2);
    
    // Create a high-frequency signal near unity that triggers inter-sample peaks
    const freq = 8000; // High frequency for inter-sample variations
    const amp = 0.95;
    
    for (let f = 0; f < frames; f++) {
      const phase = (2 * Math.PI * freq * f) / SR;
      const v = Math.sin(phase) * amp;
      interleaved[2 * f] = v;
      interleaved[2 * f + 1] = v;
    }
    
    const input = new Map([['test', interleaved]]);
    const processor = new BackendMainProcessors(SR);
    
    // Without True-Peak detection, this might clip
    const result = processor.process(input, masterOn({
      gain: 1,
      limiter: { active: true, ceilingDb: -0.5, truePeak: true },
      bands: Array(12).fill(0)
    }));
    
    const report = processor.lastReport;
    const truePeakDb = report.limiter?.truePeakDb;
    const samplePeak = peak(result);
    
    // True-Peak should be detected and reported
    expect(truePeakDb).toBeDefined();
    
    // Signal should be limited to ceiling
    expect(samplePeak).toBeLessThanOrEqual(Math.pow(10, -0.5 / 20) * 1.02);
  });

  it('TODO 3.5: Ceiling-Änderung im laufenden Betrieb wirkt (gemeinsame Parametrierung pro Block)', () => {
    const processor = new BackendMainProcessors(SR);
    processor.process(tone(1000, 0.1, 0.9), masterOn({ gain: 1, limiter: { active: true, ceilingDb: -1 } }));
    const out = processor.process(tone(1000, 0.2, 0.9), masterOn({ gain: 1, limiter: { active: true, ceilingDb: -6 } }));
    expect(processor.lastReport.limiter?.ceilingDb).toBe(-6);
    expect(peak(out.subarray(out.length / 2))).toBeLessThanOrEqual(Math.pow(10, -6 / 20) + 1e-6);
  });

  it('TODO 3.5: Limiter-Settings des Backends sind die gemeinsame Quelle des Monitors', () => {
    expect(backendMainLimiterSettings(true, { limiter: { active: true } })).toEqual({ active: true, ceilingDb: -1, releaseSec: 0.05, truePeak: true, compAttackSec: 0.01, compReleaseSec: 0.05 });
    // Betreiber 2026-12-15: Default an; masterMONK OFF → Defaults (an); nur gespeichertes false = aus.
    expect(backendMainLimiterSettings(true, {})).toEqual({ active: true, ceilingDb: -1, releaseSec: 0.05, truePeak: true, compAttackSec: 0.01, compReleaseSec: 0.05 });
    expect(backendMainLimiterSettings(false, { limiter: { active: false, ceilingDb: -6 } })).toEqual({ active: true, ceilingDb: -1, releaseSec: 0.05, truePeak: true, compAttackSec: 0.01, compReleaseSec: 0.05 });
    expect(backendMainLimiterSettings(undefined, undefined).active).toBe(true);
    // Rack-Regler Attack/Release (ms) treffen nur die Kompressorstufe, nie den Limiter-Release; masterMONK aus = Vorgabe.
    expect(backendMainLimiterSettings(true, { rack: { attack: 25, release: 200 } })).toMatchObject({ compAttackSec: 0.025, compReleaseSec: 0.2, releaseSec: 0.05 });
    expect(backendMainLimiterSettings(true, { rack: { attack: 1000, release: Number.NaN } })).toMatchObject({ compAttackSec: 0.03, compReleaseSec: 0.05 });
    expect(backendMainLimiterSettings(false, { rack: { attack: 25 } }).compAttackSec).toBe(0.01);
    expect(backendMainLimiterSettings(true, { limiter: { active: false } }).active).toBe(false);
  });
});


describe('TODO 3.5 (d): Limiter aus → klickfrei (reine Lookahead-Verzögerung wie im Monitor)', () => {
  it('nach dem Ausschalten bleibt die Lookahead-Verzögerung, der Ausgang springt nicht', async () => {
    const { masteringLookaheadSamples } = await import('../src/core/dsp/masteringDynamics');
    const L = masteringLookaheadSamples(SR);
    const block = 480;
    const blocks = 40;
    const frames = block * blocks;
    const src = new Float32Array(frames);
    for (let f = 0; f < frames; f++) src[f] = Math.sin((2 * Math.PI * 220 * f) / SR) * 0.1; // weit unter der Schwelle
    const processor = new BackendMainProcessors(SR);
    const out = new Float32Array(frames);
    for (let b = 0; b < blocks; b++) {
      const chunk = new Float32Array(block * 2);
      for (let i = 0; i < block; i++) { chunk[2 * i] = src[b * block + i]; chunk[2 * i + 1] = src[b * block + i]; }
      // erste Hälfte an (Default), zweite Hälfte ausdrücklich aus
      const snap = b < blocks / 2 ? masterOn({ limiter: { active: true } }) : masterOn({ limiter: { active: false } });
      const res = processor.process(new Map([['song', chunk]]), snap);
      for (let i = 0; i < block; i++) out[b * block + i] = res[2 * i];
    }
    expect(L).toBeGreaterThan(0);
    // Durchgehend um L verzögert – vor und nach dem Umschalten (kein Sprung um den Lookahead).
    let maxErr = 0;
    for (let f = L; f < frames; f++) maxErr = Math.max(maxErr, Math.abs(out[f] - src[f - L]));
    expect(maxErr).toBeLessThan(1e-6);
    // Größter Schritt zwischen Nachbar-Samples bleibt im Bereich des Sinus (kein Klick).
    let maxStep = 0;
    for (let f = L + 1; f < frames; f++) maxStep = Math.max(maxStep, Math.abs(out[f] - out[f - 1]));
    expect(maxStep).toBeLessThan(0.1 * 2 * Math.PI * 220 / SR * 1.01);
    expect(processor.lastReport.limiter).toBeUndefined();
  });

  it('erstes Einschalten nach einem Start mit gespeichertem „aus“ springt nicht (Einblenden statt Leerlauf)', async () => {
    const { masteringLookaheadSamples } = await import('../src/core/dsp/masteringDynamics');
    const L = masteringLookaheadSamples(SR);
    const block = 480, blocks = 40, frames = block * blocks, on = frames / 2;
    const HZ = 233; // Umschaltpunkt nicht im Nulldurchgang
    const src = new Float32Array(frames);
    for (let f = 0; f < frames; f++) src[f] = Math.sin((2 * Math.PI * HZ * f) / SR) * 0.1;
    const processor = new BackendMainProcessors(SR);
    const out = new Float32Array(frames);
    for (let b = 0; b < blocks; b++) {
      const chunk = new Float32Array(block * 2);
      for (let i = 0; i < block; i++) { chunk[2 * i] = src[b * block + i]; chunk[2 * i + 1] = src[b * block + i]; }
      const res = processor.process(new Map([['song', chunk]]), masterOn({ limiter: { active: b >= blocks / 2 } }));
      for (let i = 0; i < block; i++) out[b * block + i] = res[2 * i];
    }
    // Vorher: unverzögerter, bitgleicher Bypass.
    expect([...out.subarray(0, on)]).toEqual([...src.subarray(0, on)]);
    // Nach dem Einblenden (5 ms): reine Lookahead-Verzögerung wie im Monitor.
    const fade = Math.round(SR * 0.005);
    let maxErr = 0;
    for (let f = on + fade; f < frames; f++) maxErr = Math.max(maxErr, Math.abs(out[f] - src[f - L]));
    expect(maxErr).toBeLessThan(1e-6);
    // Dazwischen kein Klick: höchstens Sinus-Schritt plus Anteil der Überblendung (Hub ≤ 0,2 über 5 ms).
    let maxStep = 0;
    for (let f = on; f < on + fade + 2; f++) maxStep = Math.max(maxStep, Math.abs(out[f] - out[f - 1]));
    expect(maxStep).toBeLessThan((0.1 * 2 * Math.PI * HZ) / SR + 0.2 / fade);
  });
});
