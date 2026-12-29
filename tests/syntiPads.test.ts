import { describe, expect, it } from 'vitest';
import { SyntiBank, PAD_SLOTS, type SyntiPattern } from '../src/core/instrument/synti/syntiBank';
import type { PadSpec } from '../src/core/instrument/synti/padVoices';
import { buildSyntiSample } from '../src/core/instrument/synti/sampleData';
import { equalSlices, transientSlices } from '../src/core/sampler/slices';
import { amplitudeAt, BLOCK, peak, rms, run, SR } from './syntiHelpers';

const spec = (p: Partial<PadSpec> = {}): PadSpec => ({ id: 'x', start: 0, end: 1, loop: false, loopStart: 0, loopEnd: 1, crossMs: 10, reverse: false, pitch: 0, level: 1, pan: 0, ...p });
function bankWithPad(data: Float32Array, p: Partial<PadSpec> = {}, right: Float32Array | null = null): SyntiBank {
  const bank = new SyntiBank(SR, BLOCK);
  bank.handle({ kind: 'sample', id: 'x', sample: buildSyntiSample(data, right, SR) });
  bank.handle({ kind: 'pads', pads: Array.from({ length: PAD_SLOTS }, () => spec(p)) });
  return bank;
}
const tap = (bank: SyntiBank, slot = 0) => bank.handle({ kind: 'pad', on: true, slot, velocity: 1 });
const sine = (hz: number, seconds: number, amp = 0.8) => Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));
/** Pegelfaktor eines Pads bei vollem Anschlag. */
const GAIN = 0.9;
/** Größter Sprung der ersten Ableitung – Knackser stechen heraus. */
const roughness = (x: Float32Array, from: number, to: number): number => {
  let m = 0;
  for (let i = from + 2; i < to; i++) m = Math.max(m, Math.abs(x[i] - 2 * x[i - 1] + x[i - 2]));
  return m;
};

describe('Sampler-Pads', () => {
  it('spielt das Original sample-genau, stereo, ohne Versatz', () => {
    const l = sine(700, 0.2), r = sine(300, 0.2);
    const bank = bankWithPad(l, {}, r);
    tap(bank);
    const out = run(bank, 0.19);
    let err = 0;
    for (let i = 0; i < 9000; i++) err = Math.max(err, Math.abs(out.left[i] - l[i] * GAIN), Math.abs(out.right[i] - r[i] * GAIN));
    expect(err).toBeLessThan(1e-6);
  });

  it('REVERSE liefert genau die umgekehrten Samples', () => {
    const data = Float32Array.from({ length: 9600 }, (_, i) => 0.6 * Math.sin(i * 0.05) * (i / 9600));
    const bank = bankWithPad(data, { reverse: true });
    tap(bank);
    const { left } = run(bank, 0.25);
    let err = 0;
    for (let i = 60; i < 9500; i++) err = Math.max(err, Math.abs(left[i] - data[data.length - 1 - i] * GAIN));
    expect(err).toBeLessThan(1e-6);
    expect(peak(left, 9700)).toBe(0);
  });

  it('Start/Ende: nur der Ausschnitt klingt, Länge auf das Sample genau', () => {
    const data = new Float32Array(SR).map((_, i) => (i >= 12000 && i < 24000 ? 0.5 : -0.5));
    const bank = bankWithPad(data, { start: 0.25, end: 0.5 });
    tap(bank);
    const { left } = run(bank, 0.5);
    let last = left.length - 1;
    while (last >= 0 && left[last] === 0) last--;
    expect(last).toBeGreaterThan(11990);
    expect(last).toBeLessThan(12000);
    // Kein Wert der Nachbarn (−0,5) ist zu hören.
    expect(Math.min(...left)).toBeGreaterThan(-0.03);
  });

  it.each([['vorwärts', false], ['rückwärts', true]])('LOOP %s läuft endlos, exakt periodisch und ohne Knackser', (_name, reverse) => {
    // Schleife mit absichtlich unpassenden Enden (Phasensprung) in einem Ton.
    const data = sine(441, 1);
    const p = { loop: true, loopStart: 0.3123, loopEnd: 0.6457, crossMs: 20, reverse };
    const bank = bankWithPad(data, p);
    tap(bank);
    const { left } = run(bank, 3);
    const own = roughness(data, 0, SR) * GAIN;
    expect(roughness(left, 60, left.length)).toBeLessThan(own * 1.5);
    expect(rms(left, 2.5 * SR)).toBeGreaterThan(0.35);
    const size = Math.round(0.6457 * SR) - Math.round(0.3123 * SR);
    let err = 0;
    for (let i = 2 * SR; i < 2.5 * SR; i++) err = Math.max(err, Math.abs(left[i] - left[i - size]));
    expect(err).toBeLessThan(1e-5);
  });

  it('LOOP über das ganze Sample (kein Material davor) bleibt knackfrei', () => {
    const data = Float32Array.from({ length: 24000 }, (_, i) => 0.7 * Math.cos((2 * Math.PI * 220.5 * i) / SR));
    const bank = bankWithPad(data, { loop: true });
    tap(bank);
    const { left } = run(bank, 2);
    // 3-ms-Blende: größte Krümmung unter 1 % des Pegels (ein harter Sprung läge bei 60 %+).
    expect(roughness(left, 200, left.length)).toBeLessThan(0.02);
    expect(rms(left, 1.5 * SR)).toBeGreaterThan(0.4);
  });

  it('zweites Antippen beendet den Loop, Klangwechsel und LOOP-aus auch', () => {
    const bank = bankWithPad(sine(300, 0.5), { loop: true });
    tap(bank); run(bank, 0.6);
    tap(bank);
    expect(peak(run(bank, 0.2).left, 480)).toBe(0);
    tap(bank); run(bank, 0.6);
    bank.handle({ kind: 'pads', pads: Array.from({ length: PAD_SLOTS }, () => spec()) });
    expect(peak(run(bank, 0.2).left, 480)).toBe(0);
  });

  it('Tonhöhe: +12 verdoppelt die Frequenz; hohe Anteile falten nicht zurück', () => {
    const bank = bankWithPad(sine(400, 1), { pitch: 12 });
    tap(bank);
    const { left } = run(bank, 0.45);
    expect(amplitudeAt(left, 800, SR, 2400)).toBeGreaterThan(0.65);
    // 17 kHz eine Oktave höher läge bei 34 kHz und fiele auf 14 kHz zurück.
    const high = bankWithPad(sine(17000, 1), { pitch: 12 });
    tap(high);
    const folded = amplitudeAt(run(high, 0.45).left, 14000, SR, 2400);
    expect(20 * Math.log10(folded / (0.8 * GAIN))).toBeLessThan(-50);
  });

  it('Pegel und Panorama wirken', () => {
    const bank = bankWithPad(sine(400, 0.5), { level: 0.5, pan: -1 });
    tap(bank);
    const out = run(bank, 0.3);
    expect(peak(out.left, 480)).toBeCloseTo(0.8 * GAIN * 0.5, 2);
    expect(peak(out.right)).toBe(0);
  });
});

describe('Slices', () => {
  const hits = [0, 0.21, 0.5, 0.63, 0.88];
  const drums = new Float32Array(SR);
  for (const at of hits) for (let i = 0; i < 6000 && at * SR + i < SR; i++) drums[Math.round(at * SR) + i] += 0.8 * Math.sin(i * 0.12) * Math.exp(-i / 900);

  it('findet Anschläge auf 3 ms genau, ohne falsche', () => {
    const cuts = transientSlices(drums, SR);
    expect(cuts).toHaveLength(hits.length + 1);
    hits.forEach((h, i) => expect(Math.abs(cuts[i] - h)).toBeLessThan(0.003));
    expect(cuts.at(-1)).toBe(1);
    expect(transientSlices(sine(200, 1), SR)).toEqual([0, 1]);
  });

  it('teilt gleichmäßig, auch in einem Ausschnitt', () => {
    expect(equalSlices(4)).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(equalSlices(2, 0.2, 0.6)).toEqual([0.2, 0.4, 0.6]);
  });

  it('jeder Slice spielt genau seinen Abschnitt', () => {
    const cuts = transientSlices(drums, SR);
    const bank = new SyntiBank(SR, BLOCK);
    bank.handle({ kind: 'sample', id: 'x', sample: buildSyntiSample(drums, null, SR) });
    bank.handle({ kind: 'pads', pads: Array.from({ length: PAD_SLOTS }, (_, i) => (i < 5 ? spec({ start: cuts[i], end: cuts[i + 1] }) : null)) });
    tap(bank, 2);
    const { left } = run(bank, 0.3);
    const from = Math.floor(cuts[2] * SR), length = Math.ceil(cuts[3] * SR) - from;
    let err = 0;
    for (let i = 60; i < length - 160; i++) err = Math.max(err, Math.abs(left[i] - drums[from + i] * GAIN));
    expect(err).toBeLessThan(1e-6);
    expect(peak(left, length)).toBe(0);
  });
});

describe('Muster im Worklet', () => {
  const click = new Float32Array(64).fill(0.5);
  const stepSamples = 6000;
  /** Spielt `steps` Schritte im 6000er-Raster und meldet die Einsätze je Seite. */
  function play(bank: SyntiBank, pattern: SyntiPattern, steps: number) {
    bank.handle({ kind: 'pattern', pattern });
    const total = steps * stepSamples, left = new Float32Array(total + BLOCK), right = new Float32Array(total + BLOCK);
    for (let at = 0; at < total; at += BLOCK) {
      for (let s = Math.ceil(at / stepSamples); s * stepSamples < at + BLOCK && s < steps; s++) bank.step(s, s * stepSamples - at, stepSamples);
      if (bank.render(BLOCK)) { left.set(bank.left, at); right.set(bank.right, at); }
    }
    const onsets = (x: Float32Array) => { const out: number[] = []; for (let i = 1; i < x.length; i++) if (x[i] !== 0 && x[i - 1] === 0) out.push(i); return x[0] !== 0 ? [0, ...out] : out; };
    return { left: onsets(left), right: onsets(right) };
  }
  const pads = () => {
    const bank = new SyntiBank(SR, BLOCK);
    bank.handle({ kind: 'sample', id: 'x', sample: buildSyntiSample(click, null, SR) });
    bank.handle({ kind: 'pads', pads: Array.from({ length: PAD_SLOTS }, (_, i) => spec({ pan: i === 0 ? -1 : 1 })) });
    return bank;
  };
  const steps = (...on: number[]) => Array.from({ length: 16 }, (_, i) => (on.includes(i) ? 0.9 : 0));

  it('spielt die Muster aller Pads auf das Sample genau', () => {
    const r = play(pads(), { notes: [], gate: 1, tracks: [{ slot: 0, velocity: steps(0, 3, 8) }, { slot: 37, velocity: steps(1, 8) }] }, 16);
    expect(r.left).toEqual([0, 3, 8].map((s) => s * stepSamples));
    expect(r.right).toEqual([1, 8].map((s) => s * stepSamples));
  });

  it('Swing verschiebt nur jeden zweiten Schritt dieser Spur', () => {
    const r = play(pads(), { notes: [], gate: 1, tracks: [{ slot: 0, velocity: steps(0, 1, 2, 3) }, { slot: 1, velocity: steps(0, 1), swing: 0.5 }] }, 8);
    expect(r.left).toEqual([0, 1, 2, 3].map((s) => s * stepSamples));
    expect(r.right).toEqual([0, 1.25 * stepSamples]);
  });

  it('Muster aus: vorgemerkte Anschläge und Loops des Musters enden', () => {
    const bank = pads();
    bank.handle({ kind: 'pads', pads: Array.from({ length: PAD_SLOTS }, () => spec({ loop: true })) });
    bank.handle({ kind: 'sample', id: 'x', sample: buildSyntiSample(sine(200, 0.5), null, SR) });
    bank.handle({ kind: 'pattern', pattern: { notes: [], gate: 1, tracks: [{ slot: 0, velocity: [1] }] } });
    bank.step(0, 0, stepSamples);
    expect(rms(run(bank, 1).left)).toBeGreaterThan(0.2);
    bank.handle({ kind: 'pattern', pattern: null });
    run(bank, 0.05);
    expect(run(bank, 0.2).activeBlocks).toBe(0);
  });
});
