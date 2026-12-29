import { describe, expect, it } from 'vitest';
import { GrainCloud, type GrainParams } from '../src/core/instrument/synti/grainCloud';
import { buildSyntiSample } from '../src/core/instrument/synti/sampleData';
import { amplitudeAt, peak, rms, SR } from './syntiHelpers';

const base: GrainParams = { position: 0, sizeMs: 80, density: 40, spray: 0, spread: 0, freeze: false };
/**
 * Quelle: erste Sekunde 320 Hz, zweite Sekunde 880 Hz – die Lesestelle ist am Ton erkennbar. Beide liegen auf dem
 * Raster der Kornfolge (40 je Sekunde), sonst löschen sich gleichphasige Körner aus.
 */
const source = buildSyntiSample(Float32Array.from({ length: 2 * SR }, (_, i) => 0.6 * Math.sin((2 * Math.PI * (i < SR ? 320 : 880) * i) / SR)), null, SR);

function cloud(p: Partial<GrainParams>, seconds: number, ratio = 1) {
  const g = new GrainCloud(SR);
  g.start(1234);
  const n = Math.round((seconds * SR) / 16) * 16;
  const left = new Float32Array(n), right = new Float32Array(n), l = new Float32Array(16), r = new Float32Array(16);
  for (let i = 0; i < n; i += 16) { g.render(l, r, 16, source, { ...base, ...p }, ratio); left.set(l, i); right.set(r, i); }
  return { left, right };
}

describe('Granular-Quelle', () => {
  it('klingt, bleibt endlich und ist mit gleichem Startwert gleich', () => {
    const a = cloud({ spray: 0.5, spread: 1 }, 1), b = cloud({ spray: 0.5, spread: 1 }, 1);
    expect(rms(a.left)).toBeGreaterThan(0.05);
    expect(a.left.every(Number.isFinite) && a.right.every(Number.isFinite)).toBe(true);
    expect(a.left).toEqual(b.left);
  });

  it('Position und Einfrieren: gelesen wird die gewählte Stelle, eingefroren bleibt sie stehen', () => {
    const at = (x: Float32Array, hz: number, from: number) => amplitudeAt(x, hz, SR, from * SR, 0.4 * SR);
    const late = cloud({ position: 0.6, freeze: true }, 0.6).left;
    expect(at(late, 880, 0.1)).toBeGreaterThan(5 * at(late, 320, 0.1));
    const running = cloud({}, 1.7).left, frozen = cloud({ freeze: true }, 1.7).left;
    expect(at(running, 880, 1.25)).toBeGreaterThan(5 * at(running, 320, 1.25));
    expect(at(frozen, 320, 1.25)).toBeGreaterThan(5 * at(frozen, 880, 1.25));
  });

  it('Tonhöhe verschiebt den Klang, nicht das Tempo', () => {
    const up = cloud({ freeze: true }, 0.8, 2).left;
    expect(amplitudeAt(up, 640, SR, 4800)).toBeGreaterThan(5 * amplitudeAt(up, 320, SR, 4800));
  });

  it('Korngröße und Dichte: wenige kurze Körner lassen Lücken, viele lange nicht', () => {
    const gaps = (x: Float32Array) => { let n = 0; for (let i = 0; i + 240 <= x.length; i += 240) if (peak(x, i, i + 240) < 1e-4) n++; return n / (x.length / 240); };
    expect(gaps(cloud({ sizeMs: 20, density: 10, freeze: true }, 1).left)).toBeGreaterThan(0.6);
    expect(gaps(cloud({ sizeMs: 120, density: 40, freeze: true }, 1).left)).toBeLessThan(0.05);
  });

  it('Streuung und Breite wirken messbar', () => {
    const tight = cloud({ freeze: true, position: 0.45 }, 1).left, wide = cloud({ freeze: true, position: 0.45, spray: 1 }, 1).left;
    expect(amplitudeAt(wide, 880, SR, 4800)).toBeGreaterThan(3 * amplitudeAt(tight, 880, SR, 4800));
    const side = (s: number) => { const c = cloud({ spread: s, spray: 0.3 }, 1); return rms(c.left.map((v, i) => v - c.right[i])); };
    expect(side(0)).toBe(0);
    expect(side(1)).toBeGreaterThan(0.02);
  });
});
