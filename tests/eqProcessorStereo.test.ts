import { beforeAll, describe, expect, it } from 'vitest';
import { EQ_BANDS } from '../shared/eqBands';
import { writeBiquadCoefficients } from '../shared/eqMath';

const SR = 48000;

type Port = { onmessage: ((e: { data: unknown }) => void) | null; postMessage: () => void };
type Proc = { port: Port; process(i: Float32Array[][], o: Float32Array[][]): boolean };
let EqProcessor: new () => Proc;

beforeAll(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.sampleRate = SR;
  g.currentFrame = 0;
  g.AudioWorkletProcessor = class {
    port: Port = { onmessage: null, postMessage: () => {} };
  };
  g.registerProcessor = () => {};
  ({ EqProcessor } = (await import('../src/audio/worklets/eqProcessor')) as never);
});

const GAINS = [6, -4, 3, 0, -6, 5, 2, -3, 4, -2, 1, 0];
function configured(design?: 'rbj' | 'matched'): Proc {
  const p = new EqProcessor();
  if (design) p.port.onmessage!({ data: { design } });
  p.port.onmessage!({ data: { bands: EQ_BANDS.map((b, i) => ({ ...b, gain: GAINS[i] })) } });
  return p;
}
function noise(len: number, seed: number): Float32Array {
  const out = new Float32Array(len);
  let s = seed;
  for (let i = 0; i < len; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    out[i] = (s / 0xffffffff) * 2 - 1;
  }
  return out;
}
function run(p: Proc, input: Float32Array[], blocks = 8): Float32Array[] {
  const out = input.map((ch) => new Float32Array(ch.length));
  for (let b = 0; b < blocks; b++) {
    const s = b * 128;
    const inB = input.map((ch) => ch.subarray(s, s + 128));
    const outB = out.map((ch) => ch.subarray(s, s + 128));
    p.process([inB], [outB]);
  }
  return out;
}

/** Bisherige Worklet-Formeln (vor shared/eqMath), unverändert als Referenz. */
function legacyCoeffs(type: string, gain: number, freq: number, q: number): number[] {
  const w = 2 * Math.PI * freq / SR;
  const cw = Math.cos(w), sn = Math.sin(w);
  if (type === 'highpass' || type === 'lowpass') {
    const high = type === 'highpass';
    const alpha = Math.sin(w) / (2 * q);
    const cwTerm = high ? cw : -cw;
    const b0 = (1 + cwTerm) / 2, b1 = (high ? -1 : 1) * (1 + cwTerm), b2 = b0;
    const a0 = 1 + alpha, a1 = -2 * cw, a2 = 1 - alpha;
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }
  const a = Math.pow(10, gain / 40);
  if (type === 'lowshelf' || type === 'highshelf') {
    const low = type === 'lowshelf';
    const alpha = sn / 2 * Math.sqrt((a + 1 / a) * (1 / q - 1) + 2);
    const twoSA = 2 * Math.sqrt(a) * alpha;
    const sign = low ? -1 : 1;
    const b0 = a * ((a + 1) + sign * (a - 1) * cw + twoSA);
    const b1 = low ? 2 * a * ((a - 1) - (a + 1) * cw) : -2 * a * ((a - 1) + (a + 1) * cw);
    const b2 = a * ((a + 1) + sign * (a - 1) * cw - twoSA);
    const a0 = (a + 1) - sign * (a - 1) * cw + twoSA;
    const a1 = low ? -2 * ((a - 1) + (a + 1) * cw) : 2 * ((a - 1) - (a + 1) * cw);
    const a2 = (a + 1) - sign * (a - 1) * cw - twoSA;
    return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  }
  const alpha = sn / (2 * q);
  const b0 = 1 + alpha * a, b1 = -2 * cw, b2 = 1 - alpha * a;
  const a0 = 1 + alpha / a, a1 = -2 * cw, a2 = 1 - alpha / a;
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

describe('eqProcessor · Zustand je Kanal (TODO 2.4 A7)', () => {
  it('Signal nur auf L lässt R unverändert (Stille bleibt Stille)', () => {
    const p = configured();
    const left = noise(1024, 1);
    const out = run(p, [left, new Float32Array(1024)]);
    expect(out[1].every((v) => v === 0)).toBe(true);
    expect(out[0].some((v) => Math.abs(v) > 1e-3)).toBe(true);
  });

  it('identisches Signal auf L und R ergibt identische Ausgaben', () => {
    const p = configured();
    const sig = noise(1024, 7);
    const out = run(p, [sig, Float32Array.from(sig)]);
    for (let i = 0; i < sig.length; i++) expect(out[1][i]).toBe(out[0][i]);
  });

  it('Stereo-Ausgabe je Kanal gleich einer Mono-Instanz (keine Kopplung)', () => {
    const l = noise(1024, 3);
    const r = noise(1024, 9);
    const stereo = run(configured(), [l, r]);
    const monoR = run(configured(), [r]);
    for (let i = 0; i < r.length; i++) expect(stereo[1][i]).toBe(monoR[0][i]);
  });
});

describe('eqProcessor · Koeffizienten aus shared/eqMath numerisch unverändert', () => {
  it('Ausgabe bitgleich zu den bisherigen Worklet-Formeln (Mono, alle 12 Bänder, design rbj)', () => {
    const sig = noise(1024, 5);
    const out = run(configured('rbj'), [sig]);
    // Referenz: DF2T mit den alten Formeln, gleiche Klemmen wie das Worklet.
    const co = EQ_BANDS.map((b, i) => legacyCoeffs(b.type, Math.max(-24, Math.min(24, GAINS[i])),
      Math.max(10, Math.min(22000, b.freq)), Math.max(0.1, Math.min(12, b.q))));
    const z = EQ_BANDS.map(() => [0, 0]);
    for (let i = 0; i < sig.length; i++) {
      let s = sig[i];
      for (let b = 0; b < co.length; b++) {
        const c = co[b];
        const y = c[0] * s + z[b][0];
        const z0 = c[1] * s - c[3] * y + z[b][1];
        const z1 = c[2] * s - c[4] * y;
        z[b][0] = Number.isFinite(z0) ? (Math.abs(z0) < 1e-20 ? 0 : z0) : 0;
        z[b][1] = Number.isFinite(z1) ? (Math.abs(z1) < 1e-20 ? 0 : z1) : 0;
        s = y;
      }
      expect(out[0][i]).toBe(Math.fround(Number.isFinite(s) ? s : 0));
    }
  });
});

describe('eqProcessor · Standard matched (TODO 2.4 C4, Betreiber 2026-12-15)', () => {
  it('ohne design = matched: bitgleich zu DF2T mit eqMath-matched-Koeffizienten', () => {
    const sig = noise(1024, 5);
    const out = run(configured(), [sig]);
    const explicit = run(configured('matched'), [sig]);
    expect(Array.from(out[0])).toEqual(Array.from(explicit[0]));
    const co = EQ_BANDS.map((b, i) => {
      const c = new Float64Array(5);
      writeBiquadCoefficients(b.type as BiquadFilterType, Math.max(10, Math.min(22000, b.freq)), Math.max(-24, Math.min(24, GAINS[i])),
        Math.max(0.1, Math.min(12, b.q)), SR, c, true);
      return c;
    });
    const z = EQ_BANDS.map(() => [0, 0]);
    for (let i = 0; i < sig.length; i++) {
      let s = sig[i];
      for (let b = 0; b < co.length; b++) {
        const c = co[b];
        const y = c[0] * s + z[b][0];
        const z0 = c[1] * s - c[3] * y + z[b][1];
        const z1 = c[2] * s - c[4] * y;
        z[b][0] = Number.isFinite(z0) ? (Math.abs(z0) < 1e-20 ? 0 : z0) : 0;
        z[b][1] = Number.isFinite(z1) ? (Math.abs(z1) < 1e-20 ? 0 : z1) : 0;
        s = y;
      }
      expect(out[0][i]).toBe(Math.fround(Number.isFinite(s) ? s : 0));
    }
    // RBJ unterscheidet sich (Glocken wirklich matched)
    expect(Array.from(run(configured('rbj'), [sig])[0])).not.toEqual(Array.from(out[0]));
  });
});
