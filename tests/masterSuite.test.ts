/**
 * Mastering-Kette (Betreiber 2026-12-29): 15-Band-EQ, Sättigung/Exciter, Multiband-Kompressor,
 * Bus-Kompressor, Stereobild, Limiter – gemessen an Tönen, nicht am Code.
 */
import { describe, expect, it } from 'vitest';
import { MASTER_EQ_BANDS } from '../shared/eqBands';
import { chainMagnitude } from '../shared/eqMath';
import { FilterBank, type FilterSpec } from '../src/core/dsp/filterBank';
import { MasterSuiteStage } from '../src/core/dsp/masterSuite';
import { DSP_MAX_FILTERS, masterEqOverrides, suiteSettings } from '../src/core/dsp/masterSuiteSettings';

const SR = 48000;
type Stereo = [Float64Array, Float64Array];
const tone = (freq: number, amp: number, sec = 1, sr = SR): Float64Array => Float64Array.from({ length: Math.round(sec * sr) }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / sr));
const both = (x: Float64Array): Stereo => [x.slice(), x.slice()];
const run = (stage: MasterSuiteStage, chans: Stereo, block = 128): Stereo => {
  for (let s = 0; s < chans[0].length; s += block) {
    const n = Math.min(block, chans[0].length - s);
    stage.process([chans[0].subarray(s, s + n), chans[1].subarray(s, s + n)], n);
  }
  return chans;
};
/** Amplitude eines Tons in der zweiten Hälfte (Goertzel über ganze Perioden). */
const amplitude = (y: ArrayLike<number>, freq: number, sr = SR): number => {
  const from = Math.floor(y.length / 2); let re = 0, im = 0;
  for (let i = from; i < y.length; i++) { const w = (2 * Math.PI * freq * i) / sr; re += y[i] * Math.cos(w); im += y[i] * Math.sin(w); }
  return (2 * Math.hypot(re, im)) / (y.length - from);
};
const db = (v: number): number => 20 * Math.log10(v);
const suite = (raw: unknown, maxFilters?: number, sr = SR): MasterSuiteStage => { const s = new MasterSuiteStage(sr, 2, maxFilters); s.configure(true, raw); return s; };
const maxStep = (y: ArrayLike<number>): number => { let m = 0; for (let i = 1; i < y.length; i++) m = Math.max(m, Math.abs(y[i] - y[i - 1])); return m; };

describe('Neutral', () => {
  it('ohne Stand, inaktiv und mit abgeschalteten Stufen bitgleich', () => {
    const x = both(tone(440, 0.8, 0.2));
    for (const raw of [undefined, null, {}, 'kaputt', { eq: { on: true, gains: Array(15).fill(0) } }, { sat: { on: true, drive: 0 } }, { stereo: { on: true } }, { comp: { threshold: -40, ratio: 10 } }]) {
      const s = suite(raw); expect(s.idle()).toBe(true); expect(s.latencySamples).toBe(0);
      const y = run(s, [x[0].slice(), x[1].slice()]);
      expect(y[0]).toEqual(x[0]); expect(y[1]).toEqual(x[1]);
    }
    const off = new MasterSuiteStage(SR);
    off.configure(false, { eq: { on: true, gains: Array(15).fill(6) }, comp: { on: true }, limiter: { on: true, gain: 6 } });
    expect(run(off, [x[0].slice(), x[1].slice()])[0]).toEqual(x[0]);
  });

  it('Unsinn wird auf die Grenzen gezogen, NaN im Signal bleibt nicht hängen', () => {
    const s = suiteSettings({ comp: { on: true, ratio: 1e9, attack: Number.NaN, threshold: 'x' }, mb: { bands: 'x' }, sat: { drive: -5 }, filters: [{ type: 'quatsch' }, null, { type: 'peaking', freq: 1e9, gain: 99, q: 0 }] });
    expect(s.comp).toMatchObject({ ratio: 10, attack: 20, threshold: -14 });
    expect(s.mb.bands).toHaveLength(3); expect(s.sat.drive).toBe(0);
    expect(s.filters).toEqual([{ type: 'peaking', freq: 20000, gain: 24, q: 0.1, slope: 12 }]);
    const stage = suite({ eq: { on: true, gains: Array(15).fill(3) }, sat: { on: true, drive: 9, exciter: 0.5 }, mb: { on: true }, comp: { on: true }, stereo: { on: true, width: 1.5, monoHz: 100, depth: 0.5 }, limiter: { on: true } });
    const x = both(tone(300, 0.5)); x[0][5000] = Number.NaN; x[1][6000] = Number.POSITIVE_INFINITY;
    const y = run(stage, x);
    expect(y[0].every(Number.isFinite) && y[1].every(Number.isFinite)).toBe(true);
    expect(amplitude(y[0], 300)).toBeGreaterThan(0.05);
  });
});

describe('15-Band-EQ (minimalphasig)', () => {
  it('jedes Band folgt der gemeinsamen EQ-Mathematik, 48 und 96 kHz', () => {
    const gains = [4, -3, 2, 0, -5, 3, 0, 6, -2, 1, 0, -4, 3, 2, 5];
    for (const sr of [48000, 96000]) for (const f of [30, 100, 400, 1000, 3000, 9000, 16000]) {
      const y = run(suite({ eq: { on: true, gains } }, undefined, sr), both(tone(f, 0.05, 1, sr)));
      const want = db(chainMagnitude(MASTER_EQ_BANDS.map((b, i) => ({ type: b.type, freq: b.freq, q: b.q, gainDb: gains[i], matched: true })), f, sr));
      expect(Math.abs(db(amplitude(y[0], f, sr) / 0.05) - want)).toBeLessThan(0.05);
    }
  });

  it('Umschalten, Gain- und Typwechsel knacken nicht', () => {
    const s = new MasterSuiteStage(SR), x = both(tone(200, 0.3, 1)), limit = maxStep(x[0]);
    const raws = [{ eq: { on: true, gains: Array(15).fill(0).map((_, i) => (i === 6 ? 6 : 0)) } }, { eq: { on: true, gains: Array(15).fill(0).map((_, i) => (i === 6 ? -6 : 0)) } }, { eq: { on: false } }];
    for (let b = 0, at = 0; at < SR; b++, at += 128) {
      if (b % 90 === 10) s.configure(true, raws[Math.floor(b / 90) % 3]);
      s.process([x[0].subarray(at, at + 128), x[1].subarray(at, at + 128)], Math.min(128, SR - at));
    }
    expect(maxStep(x[0])).toBeLessThan(limit * 2.2);
  });
});

describe('Freie Filter (dspMONK)', () => {
  const measure = (filters: FilterSpec[], f: number): number => {
    const y = run(suite({ filters }, DSP_MAX_FILTERS), both(tone(f, 0.05, 2)));
    return db(amplitude(y[0], f) / 0.05);
  };
  it('Hoch-/Tiefpass, Notch und Shelves', () => {
    expect(measure([{ type: 'highpass', freq: 100, gain: 0, q: 0.707, slope: 24 }], 50)).toBeCloseTo(-24.1, 0);
    expect(measure([{ type: 'lowpass', freq: 1000, gain: 0, q: 0.707, slope: 48 }], 2000)).toBeLessThan(-47);
    expect(measure([{ type: 'notch', freq: 1000, gain: 0, q: 5 }], 1000)).toBeLessThan(-60);
    expect(measure([{ type: 'lowshelf', freq: 200, gain: 6, q: 0.7 }], 30)).toBeCloseTo(6, 0);
  });

  it('Linkwitz-Transformation: Box 50 Hz/Q 0,9 → 30 Hz/Q 0,707 (Tiefgang +8,9 dB, oben neutral)', () => {
    const lt: FilterSpec = { type: 'linkwitz', freq: 50, gain: 0, q: 0.9, targetFreq: 30, targetQ: 0.707 };
    expect(measure([lt], 5)).toBeCloseTo(40 * Math.log10(50 / 30), 0);
    expect(Math.abs(measure([lt], 5000))).toBeLessThan(0.05);
    // Box × Transformation = Zielkurve.
    const box = (f: number, f0: number, q: number) => (f / f0) ** 2 / Math.hypot(1 - (f / f0) ** 2, f / f0 / q);
    for (const f of [20, 40, 80]) expect(measure([lt], f)).toBeCloseTo(db(box(f, 30, 0.707) / box(f, 50, 0.9)), 1);
  });

  it('Tiefenanhebung der Linkwitz-Transformation ist auf 24 dB begrenzt', () => {
    expect(measure([{ type: 'linkwitz', freq: 80, gain: 0, q: 0.7, targetFreq: 10, targetQ: 0.7 }], 4)).toBeLessThan(24.5);
  });

  it('Filterwechsel und Abschalten enden bitgleich', () => {
    const bank = new FilterBank(SR, 4), x = tone(100, 0.5, 0.5);
    bank.configure([{ type: 'highpass', freq: 200, gain: 0, q: 0.7 }], true);
    bank.process([x.slice()], 12000); expect(bank.idle()).toBe(false);
    bank.configure([], true);
    bank.process([x.slice()], 12000); expect(bank.idle()).toBe(true);
    const y = x.slice(); bank.process([y], y.length); expect(y).toEqual(x);
  });
});

describe('Sättigung und Exciter', () => {
  it('Band erzeugt ungerade, Röhre auch gerade Obertöne; kein Gleichanteil, 3 Samples Latenz', () => {
    const h = (raw: object, k: number) => db(amplitude(run(suite({ sat: { on: true, drive: 12, ...raw } }), both(tone(500, 0.5)))[0], 500 * k));
    expect(h({}, 3)).toBeGreaterThan(-40); expect(h({}, 2)).toBeLessThan(-90);
    expect(h({ tube: true }, 2)).toBeGreaterThan(-40);
    const y = run(suite({ sat: { on: true, drive: 12, tube: true } }), both(tone(500, 0.5)))[0];
    let sum = 0; for (let i = SR / 2; i < SR; i++) sum += y[i];
    expect(Math.abs(sum / (SR / 2))).toBeLessThan(1e-3);
    expect(suite({ sat: { on: true, drive: 6 } }).latencySamples).toBe(3);
  });

  it('macht leise Anteile lauter, ohne die Spitzen anzuheben', () => {
    const at = (amp: number) => amplitude(run(suite({ sat: { on: true, drive: 9 } }), both(tone(500, amp)))[0], 500) / amp;
    expect(at(0.01)).toBeGreaterThan(1.1);
    expect(at(1)).toBeLessThanOrEqual(1);
  });

  it('Exciter gibt nur Höhen dazu, Grundton und Bass bleiben', () => {
    const raw = { sat: { on: true, exciter: 1, exciterHz: 4000 } };
    const hi = run(suite(raw), both(tone(6000, 0.2)))[0];
    expect(db(amplitude(hi, 12000))).toBeGreaterThan(-50);
    const lo = run(suite(raw), both(tone(100, 0.2)))[0];
    expect(Math.abs(db(amplitude(lo, 100) / 0.2))).toBeLessThan(0.05);
    expect(db(amplitude(lo, 300))).toBeLessThan(-90);
  });
});

describe('Kompressoren und Limiter', () => {
  it('Multiband: ohne Reduktion eben, Bässe werden unabhängig von Höhen gedrückt', () => {
    const flat = { mb: { on: true, bands: [0, 1, 2].map(() => ({ threshold: 0, ratio: 1 })) } };
    for (const f of [40, 120, 600, 2500, 9000]) expect(Math.abs(db(amplitude(run(suite(flat), both(tone(f, 0.2)))[0], f) / 0.2))).toBeLessThan(0.02);
    const low = suite({ mb: { on: true, bands: [{ threshold: -30, ratio: 4 }, { threshold: 0 }, { threshold: 0 }] } });
    const x = both(tone(50, 0.5)), hi = tone(8000, 0.1);
    for (const c of x) for (let i = 0; i < c.length; i++) c[i] += hi[i];
    const y = run(low, x)[0];
    expect(db(amplitude(y, 50) / 0.5)).toBeLessThan(-12);
    expect(Math.abs(db(amplitude(y, 8000) / 0.1))).toBeLessThan(0.3);
    expect(low.report.bandDb[0]).toBeGreaterThan(12); expect(low.report.bandDb[2]).toBeLessThan(0.1);
  });

  it('Bus-Kompressor folgt der Kennlinie; Mischung und Aufholpegel wirken', () => {
    const level = (raw: object, amp = 0.5) => db(amplitude(run(suite({ comp: { on: true, threshold: -20, ratio: 4, knee: 0, attack: 0.5, release: 500, ...raw } }), both(tone(1000, amp)))[0], 1000));
    expect(level({})).toBeGreaterThan(-17.5); expect(level({})).toBeLessThan(-15.5); // −6 → −20 + 14/4 = −16,5 dB
    expect(level({}, 0.05)).toBeCloseTo(db(0.05), 2);
    expect(level({ makeup: 6 }) - level({})).toBeCloseTo(6, 1);
    expect(level({ mix: 0 })).toBeCloseTo(db(0.5), 2);
  });

  it('Limiter hält die Decke (nach 5 ms Einblendung), Anhebung wirkt darunter', () => {
    const s = suite({ limiter: { on: true, gain: 12, ceiling: -3 } }, DSP_MAX_FILTERS), y = run(s, both(tone(997, 0.7)))[0];
    let peak = 0; for (const v of y.subarray(480)) peak = Math.max(peak, Math.abs(v));
    expect(db(peak)).toBeLessThanOrEqual(-3 + 1e-6); expect(s.report.limiterDb).toBeGreaterThan(5);
    expect(db(amplitude(run(suite({ limiter: { gain: 6 } }), both(tone(997, 0.1)))[0], 997) / 0.1)).toBeCloseTo(6, 2);
  });
});

describe('Stereobild', () => {
  const sideTone = (f: number): Stereo => { const x = tone(f, 0.2); return [x, x.map((v) => -v)]; };
  it('Breite 0 = mono, 2 = doppelte Seiten; Mitte bleibt gleich', () => {
    expect(amplitude(run(suite({ stereo: { on: true, width: 0 } }), sideTone(1000))[0], 1000)).toBeLessThan(1e-6);
    expect(amplitude(run(suite({ stereo: { on: true, width: 2 } }), sideTone(1000))[0], 1000)).toBeCloseTo(0.4, 4);
    expect(amplitude(run(suite({ stereo: { on: true, width: 2 } }), both(tone(1000, 0.2)))[0], 1000)).toBeCloseTo(0.2, 6);
  });
  it('Mono-Bass nimmt nur tiefe Seitenanteile weg; Tiefe lässt die Monosumme unverändert', () => {
    expect(amplitude(run(suite({ stereo: { on: true, monoHz: 150 } }), sideTone(40))[0], 40)).toBeLessThan(0.02);
    expect(amplitude(run(suite({ stereo: { on: true, monoHz: 150 } }), sideTone(2000))[0], 2000)).toBeCloseTo(0.2, 2);
    const x = tone(1000, 0.2), y = run(suite({ stereo: { on: true, depth: 1 } }), both(x));
    let mono = 0, side = 0;
    for (let i = SR / 2; i < SR; i++) { mono = Math.max(mono, Math.abs((y[0][i] + y[1][i]) / 2 - x[i])); side = Math.max(side, Math.abs(y[0][i] - y[1][i]) / 2); }
    expect(mono).toBeLessThan(1e-12); expect(side).toBeGreaterThan(0.02);
  });
});

describe('Vorrang und Blockgrößen', () => {
  it('masterMONK-EQ an = eqMONK umgangen', () => {
    expect(masterEqOverrides(true, { eq: { on: true } })).toBe(true);
    expect(masterEqOverrides(false, { eq: { on: true } })).toBe(false);
    expect(masterEqOverrides(true, { eq: { on: false, gains: Array(15).fill(3) } })).toBe(false);
    expect(masterEqOverrides(true, undefined)).toBe(false);
  });
  it('Ergebnis hängt eingeschwungen nicht von der Blockgröße ab; Leeren entfernt Klangreste', () => {
    const raw = { eq: { on: true, gains: [3, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 0, 0, 0, -4] }, sat: { on: true, drive: 6, exciter: 0.5 }, mb: { on: true }, comp: { on: true }, stereo: { on: true, width: 1.4, monoHz: 120, depth: 0.5 } };
    const a = run(suite(raw), both(tone(220, 0.4)), 128), b = run(suite(raw), both(tone(220, 0.4)), 480);
    let diff = 0; for (let i = SR / 2; i < SR; i++) diff = Math.max(diff, Math.abs(a[0][i] - b[0][i]));
    expect(diff).toBeLessThan(1e-3);
    const s = suite(raw); run(s, both(tone(220, 0.4))); s.clear();
    const silent = run(s, [new Float64Array(SR / 10), new Float64Array(SR / 10)]);
    expect(silent[0].every((v) => Math.abs(v) < 1e-9)).toBe(true);
  });
});
