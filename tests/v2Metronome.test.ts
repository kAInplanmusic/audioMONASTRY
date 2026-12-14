import { describe, expect, it } from 'vitest';
import {
  V2Metronome,
  clickGroupSize,
  sanitizeTimeSignature,
  timeSignatureLabel,
  timeSignatureParts,
} from '../src/core/audio/live/V2Metronome';
import { V2SampleClock, type V2ScheduledStep } from '../src/core/audio/live/V2SampleClock';
import { V2SinkEngine } from '../src/core/audio/live/V2SinkEngine';
import { transportReadout } from '../src/components/MastergraphReadout';
import { isMemoryOnlyKey } from '../src/utils/storage';
import type { IProcessingContext } from '../src/core/audio/types';

const SR = 48000;
const BLOCK = 128;

interface Onset { frame: number; peak: number }

/**
 * Bildet den v2SinkProcessor nach: Transport-Uhr → gefeuerte Steps →
 * `metronome.onStep(step, offset, latency)` → Engine-Render. Liefert die
 * Klick-Onsets im lokalen Monitor-Ausgang und je Block den Main-Puffer.
 */
function run(opts: { timeSignature: string; enabled: boolean; latency?: number; seconds: number; testTone?: boolean }) {
  const engine = new V2SinkEngine(SR, BLOCK);
  if (opts.testTone) engine.setTestTone(true, 440, 0.2);
  engine.metronome.setEnabled(opts.enabled);
  engine.metronome.setVolume(1);
  engine.metronome.setTimeSignature(opts.timeSignature);
  const clock = new V2SampleClock({ sampleRate: SR, stepCount: 16, bpm: 120, swing: 0 });
  clock.playing = true;
  engine.metronome.resetBar();
  const out: V2ScheduledStep[] = Array.from({ length: 8 }, () => ({ step: 0, frame: 0, time: 0, swing: 0, gate: 0, secondsPerStep: 0 }));
  const ctx: IProcessingContext = { sampleRate: SR, bufferSize: BLOCK, quantum: BLOCK / SR, currentTime: 0 };
  const blocks = Math.ceil((opts.seconds * SR) / BLOCK);
  const onsets: Onset[] = [];
  const mains: Float32Array[] = [];
  let silentRun = 0;
  for (let b = 0; b < blocks; b++) {
    const frame0 = b * BLOCK;
    const n = clock.processBlockInto(frame0, BLOCK, out);
    for (let k = 0; k < n; k++) engine.metronome.onStep(out[k].step, out[k].frame - frame0, opts.latency ?? 0);
    ctx.currentTime = frame0 / SR;
    const monitor = engine.render(ctx);
    const main = engine.studio.masterMastering.outputs[0].buffer?.[0];
    mains.push(Float32Array.from(main ?? []));
    const left = monitor[0];
    for (let i = 0; i < BLOCK; i++) {
      const v = Math.abs(left[i]);
      if (v > 1e-4) {
        if (silentRun > 200) onsets.push({ frame: frame0 + i, peak: v });
        silentRun = 0;
      } else {
        silentRun++;
      }
    }
  }
  return { onsets, mains };
}

describe('TODO 2.6 I1 – Metronom aus der Transport-Uhr', () => {
  it('120 BPM / 48 kHz / 4/4: Klick alle 24000 Samples, Betonung jede 4.', () => {
    const { onsets } = run({ timeSignature: '4/4', enabled: true, seconds: 4.2 });
    expect(onsets.length).toBeGreaterThanOrEqual(8);
    const first = onsets[0].frame;
    onsets.forEach((o, i) => expect(o.frame - first).toBe(i * 24000));
    const accents = onsets.map((o) => o.peak > 0.8);
    accents.forEach((a, i) => expect(a).toBe(i % 4 === 0));
  });

  it('3/4 und 5/4: Viertel-Raster, Betonung jede 3./5.', () => {
    for (const [sig, n] of [['3/4', 3], ['5/4', 5]] as const) {
      const { onsets } = run({ timeSignature: sig, enabled: true, seconds: 6.2 });
      const first = onsets[0].frame;
      onsets.forEach((o, i) => {
        expect(o.frame - first).toBe(i * 24000);
        expect(o.peak > 0.8).toBe(i % n === 0);
      });
    }
  });

  it('6/8 und 7/8: Achtel-Raster (12000 Samples), Betonung jede 6./7.', () => {
    for (const [sig, n] of [['6/8', 6], ['7/8', 7]] as const) {
      const { onsets } = run({ timeSignature: sig, enabled: true, seconds: 4.2 });
      expect(onsets.length).toBeGreaterThanOrEqual(14);
      const first = onsets[0].frame;
      onsets.forEach((o, i) => {
        expect(o.frame - first).toBe(i * 12000);
        expect(o.peak > 0.8).toBe(i % n === 0);
      });
    }
  });

  it('6/8: Schläge auf punktierten Vierteln (Achtel 1 und 4), übrige Achtel leise', () => {
    const { onsets } = run({ timeSignature: '6/8', enabled: true, seconds: 4.2 });
    onsets.forEach((o, i) => {
      const pos = i % 6;
      if (pos === 0) expect(o.peak).toBeGreaterThan(0.8);
      else if (pos === 3) expect(o.peak).toBeCloseTo(0.6, 2);
      else expect(o.peak).toBeCloseTo(0.3, 2);
    });
  });

  it('7/8: keine Gruppierung, jede Achtel als normaler Schlag', () => {
    const { onsets } = run({ timeSignature: '7/8', enabled: true, seconds: 4.2 });
    onsets.forEach((o, i) => {
      if (i % 7 === 0) expect(o.peak).toBeGreaterThan(0.8);
      else expect(o.peak).toBeCloseTo(0.6, 2);
    });
  });

  it('clickGroupSize: nur zusammengesetzte x/8 gruppieren', () => {
    expect(clickGroupSize('6/8')).toBe(3);
    expect(clickGroupSize('7/8')).toBe(1);
    expect(clickGroupSize('4/4')).toBe(1);
    expect(clickGroupSize('3/4')).toBe(1);
  });

  it('Klick liegt genau auf dem Step-Frame der Uhr plus Main-Latenz', () => {
    const plain = run({ timeSignature: '4/4', enabled: true, seconds: 1.2 });
    const delayed = run({ timeSignature: '4/4', enabled: true, seconds: 1.2, latency: 240 });
    // Erster Viertel-Step der Uhr (Step 0) feuert nach genau einem 16tel.
    expect(plain.onsets[0].frame).toBeGreaterThan(0);
    expect(delayed.onsets[0].frame - plain.onsets[0].frame).toBe(240);
  });

  it('Klick ist im Main-Ausgang nicht messbar (Main bitgleich mit/ohne Metronom)', () => {
    const off = run({ timeSignature: '4/4', enabled: false, seconds: 2.2, testTone: true });
    const on = run({ timeSignature: '4/4', enabled: true, seconds: 2.2, testTone: true });
    expect(on.mains.length).toBe(off.mains.length);
    for (let b = 0; b < on.mains.length; b++) expect(on.mains[b]).toEqual(off.mains[b]);
  });

  it('aus = kein Klick im Monitor; Zähler läuft weiter', () => {
    const { onsets } = run({ timeSignature: '4/4', enabled: false, seconds: 2.2 });
    expect(onsets).toHaveLength(0);
    const m = new V2Metronome(SR);
    m.setTimeSignature('3/4');
    m.setVolume(1);
    const l = new Float32Array(BLOCK);
    m.onStep(0, 0); m.onStep(4, 30); m.onStep(8, 60);
    m.mixInto(l, null, BLOCK);
    expect(l.every((v) => v === 0)).toBe(true);
    m.setEnabled(true);
    m.onStep(12, 10); // vierter Schlag = nächste Eins (betont)
    m.mixInto(l, null, BLOCK);
    expect(l.slice(0, 10).every((v) => v === 0)).toBe(true);
    expect(l[10]).toBeCloseTo(1, 5);
  });

  it('Lautstärke wird geklemmt, Metronom-Stand ist Arbeitsspeicher', () => {
    const m = new V2Metronome(SR);
    m.setVolume(3); expect(m.currentVolume).toBe(1);
    m.setVolume(-1); expect(m.currentVolume).toBe(0);
    m.setVolume(Number.NaN); expect(m.currentVolume).toBe(0);
    expect(isMemoryOnlyKey('audiomonastry_metronome')).toBe(true);
  });
});

describe('TODO 2.6 I3 – Taktart-Sanitizer und Anzeige', () => {
  it('lässt nur die fünf Taktarten zu, sonst 4/4', () => {
    expect(sanitizeTimeSignature('3/4')).toBe('3/4');
    expect(sanitizeTimeSignature('6 / 8')).toBe('6/8');
    expect(sanitizeTimeSignature({ numerator: 7, denominator: 8 })).toBe('7/8');
    for (const bad of ['9/8', '4/3', '', null, undefined, 44, '5/4x', { numerator: '5', denominator: 4 }]) {
      expect(sanitizeTimeSignature(bad)).toBe('4/4');
    }
    expect(timeSignatureParts('6/8')).toEqual({ numerator: 6, denominator: 8 });
    expect(timeSignatureLabel('5/4')).toBe('5 / 4');
  });

  it('Takt.Schlag-Anzeige folgt der Taktart', () => {
    // 120 BPM: 1 Viertel = 0,5 s.
    expect(transportReadout(1.5, 120, 3).position).toBe('2.1');
    expect(transportReadout(1.5, 120, 4).position).toBe('1.4');
    // 6/8: Achtel = 0,25 s → 1,5 s = 6 Achtel = Takt 2, Schlag 1.
    expect(transportReadout(1.5, 120, 6, 8).position).toBe('2.1');
  });
});
