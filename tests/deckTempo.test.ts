import { describe, expect, it } from 'vitest';
import {
  PITCH_RANGES,
  calculateSync,
  deckBpm,
  phaseSyncPosition,
  pitchFromRate,
  pitchPercent,
  rateForSync,
  rateFromPitch,
} from '../src/core/mixer/deckTempo';

describe('deckTempo: Fader und Rate', () => {
  it('rate = 1 + pitch × range für ±8/±16/±50 %', () => {
    expect(PITCH_RANGES).toEqual([0.08, 0.16, 0.5]);
    expect(rateFromPitch(0)).toBe(1);
    expect(rateFromPitch(1)).toBeCloseTo(1.08);
    expect(rateFromPitch(-1)).toBeCloseTo(0.92);
    expect(rateFromPitch(0.5, 0.16)).toBeCloseTo(1.08);
    expect(rateFromPitch(-1, 0.5)).toBeCloseTo(0.5);
    expect(rateFromPitch(1, 0.5)).toBeCloseTo(1.5);
  });

  it('klemmt Fader außerhalb -1..1 und behandelt ungültige Werte als Mitte', () => {
    expect(rateFromPitch(3)).toBeCloseTo(1.08);
    expect(rateFromPitch(-3, 0.16)).toBeCloseTo(0.84);
    expect(rateFromPitch(Number.NaN)).toBe(1);
  });

  it('pitchFromRate ist die Umkehrung, geklemmt', () => {
    for (const range of PITCH_RANGES) {
      for (const p of [-1, -0.37, 0, 0.25, 1]) {
        expect(pitchFromRate(rateFromPitch(p, range), range)).toBeCloseTo(p, 10);
      }
    }
    expect(pitchFromRate(2)).toBe(1);
    expect(pitchFromRate(0.1, 0.16)).toBe(-1);
    expect(pitchFromRate(Number.NaN)).toBe(0);
  });

  it('deckBpm = trackBpm × rate; Prozentanzeige', () => {
    expect(deckBpm(125, 1.04)).toBeCloseTo(130);
    expect(deckBpm(0, 1.04)).toBe(0);
    expect(pitchPercent(0.5)).toBeCloseTo(4);
    expect(pitchPercent(-1, 0.5)).toBeCloseTo(-50);
  });
});

describe('deckTempo: SYNC', () => {
  it('rateForSync bringt das Deck auf die Master-BPM', () => {
    expect(rateForSync(120, 126)).toBeCloseTo(1.05);
    expect(deckBpm(120, rateForSync(120, 126))).toBeCloseTo(126);
  });

  it('klemmt auf den Bereich', () => {
    expect(rateForSync(100, 140)).toBeCloseTo(1.08);
    expect(rateForSync(100, 140, 0.16)).toBeCloseTo(1.16);
    expect(rateForSync(100, 140, 0.5)).toBeCloseTo(1.4);
    expect(rateForSync(140, 70)).toBeCloseTo(0.92);
  });

  it('ungültige BPM lassen die Rate bei 1', () => {
    expect(rateForSync(0, 120)).toBe(1);
    expect(rateForSync(120, Number.NaN)).toBe(1);
  });

  it('calculateSync liefert Rate, Fader und inRange', () => {
    const ok = calculateSync(120, 126);
    expect(ok.rate).toBeCloseTo(1.05);
    expect(ok.pitch).toBeCloseTo(0.625);
    expect(ok.deckBpm).toBeCloseTo(126);
    expect(ok.inRange).toBe(true);
    const clamped = calculateSync(100, 140);
    expect(clamped.pitch).toBe(1);
    expect(clamped.inRange).toBe(false);
  });
});

describe('deckTempo: Phase auf den nächsten Takt', () => {
  const base = { trackBpm: 120, firstBeatSec: 0, beatsPerBar: 4, masterBpm: 120 };

  it('bereits taktgleich → keine Verschiebung', () => {
    expect(phaseSyncPosition({ ...base, deckPosition: 10, masterSeconds: 2 })).toBeCloseTo(10);
  });

  it('verschiebt um die Phasendifferenz (kürzester Weg)', () => {
    // Master auf Schlag 1 des Takts (0.5 s), Deck auf Schlag 0 → +0.5 s.
    expect(phaseSyncPosition({ ...base, deckPosition: 10, masterSeconds: 0.5 })).toBeCloseTo(10.5);
    // Master auf Schlag 3 → näher ist −1 Schlag.
    expect(phaseSyncPosition({ ...base, deckPosition: 10, masterSeconds: 1.5 })).toBeCloseTo(9.5);
  });

  it('berücksichtigt den ersten Beat und verschiedene BPM', () => {
    const pos = phaseSyncPosition({ trackBpm: 128, firstBeatSec: 0.3, beatsPerBar: 4, deckPosition: 20, masterSeconds: 7, masterBpm: 128 })!;
    const deckBeats = ((pos - 0.3) * 128) / 60;
    const masterBeats = (7 * 128) / 60;
    const d = (((deckBeats - masterBeats) % 4) + 4) % 4;
    expect(Math.min(d, 4 - d)).toBeCloseTo(0, 6);
    expect(Math.abs(pos - 20)).toBeLessThanOrEqual((2 * 60) / 128 + 1e-9);
  });

  it('ungültige Eingaben → null; nie negativ', () => {
    expect(phaseSyncPosition({ ...base, trackBpm: 0, deckPosition: 1, masterSeconds: 0 })).toBeNull();
    expect(phaseSyncPosition({ ...base, beatsPerBar: 0, deckPosition: 1, masterSeconds: 0 })).toBeNull();
    expect(phaseSyncPosition({ ...base, deckPosition: 0, masterSeconds: 1.5 })).toBe(0);
  });
});
