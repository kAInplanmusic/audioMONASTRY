/**
 * F2 Key Lock: WSOLA-Stretch in der V2-Deck-Stimme (`V2SinkEngine.renderSampleBlock`).
 * Abnahme: bei ±8 % Rate bleibt die Grundfrequenz eines Testtons innerhalb ±5 Cent;
 * ohne Key Lock bitgleich zum bisherigen Resampling; Umschalten ohne Klick/NaN;
 * keine Allokation im Render-Pfad.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { V2SinkEngine } from '../src/core/audio/live/V2SinkEngine';
import { KEY_LOCK_STRETCH_LATENCY_SAMPLES } from '../src/core/audio/live/keyLockStretcher';
import { instantiateRubberBand, type RubberBandExports } from '../src/core/audio/live/rubberBandKeyLock';
import { KEY_LOCK_STRETCH_AVAILABLE, deckSemitoneShift } from '../src/core/mixer/deckKey';

const SR = 48000;
const BLOCK = 128;
const F0 = 440;

type Render = (state: unknown, outL: Float32Array, outR: Float32Array | null, mono: Float32Array[], stereo: Float32Array[], len: number, sr: number) => Float32Array[];
function setup(stereo = false, rb: RubberBandExports | null = null) {
  const e = new V2SinkEngine(SR, BLOCK);
  if (rb) e.setKeyLockRubberBand(rb);
  const n = SR * 6;
  const src = new Float32Array(n);
  for (let i = 0; i < n; i++) src[i] = 0.5 * Math.sin((2 * Math.PI * F0 * i) / SR);
  e.setSampleBuffer('channel1', src, stereo ? src.slice() : null, SR);
  const outL = new Float32Array(BLOCK);
  const outR = new Float32Array(BLOCK);
  const priv = e as unknown as { samplePlayback: Map<string, unknown>; renderSampleBlock: Render };
  const state = priv.samplePlayback.get('channel1')!;
  const block = (): Float32Array => priv.renderSampleBlock.call(e, state, outL, outR, [outL], [outL, outR], BLOCK, SR)[0];
  return { e, block };
}

function capture(block: () => Float32Array, blocks: number): Float32Array {
  const out = new Float32Array(blocks * BLOCK);
  for (let b = 0; b < blocks; b++) out.set(block(), b * BLOCK);
  return out;
}

/** Grundfrequenz aus linear interpolierten steigenden Nulldurchgängen. */
function fundamental(x: Float32Array, skip = 4096): number {
  let first = -1;
  let last = -1;
  let count = 0;
  for (let i = skip + 1; i < x.length; i++) {
    if (x[i - 1] < 0 && x[i] >= 0) {
      const t = i - 1 + x[i - 1] / (x[i - 1] - x[i]);
      if (first < 0) first = t; else count++;
      last = t;
    }
  }
  return (count * SR) / (last - first);
}

const cents = (f: number) => 1200 * Math.log2(f / F0);

describe('F2 Key Lock (WSOLA im V2-Sink)', () => {
  for (const rate of [0.92, 1.08]) {
    it(`Rate ${rate}: mit Key Lock bleibt die Tonhöhe (±5 Cent), ohne verschiebt sie sich`, () => {
      const on = setup();
      on.e.setSampleKeyLock('channel1', true);
      on.e.triggerSample('channel1', { offset: 0, rate });
      const y = capture(on.block, 400);
      expect(Math.abs(cents(fundamental(y)))).toBeLessThan(5);

      const off = setup();
      off.e.triggerSample('channel1', { offset: 0, rate });
      const z = capture(off.block, 400);
      expect(Math.abs(cents(fundamental(z)) - 1200 * Math.log2(rate))).toBeLessThan(5);
    });
  }

  it('Tempo folgt der Rate: Deck-Position läuft mit rate', () => {
    const t = setup();
    t.e.setSampleKeyLock('channel1', true);
    t.e.triggerSample('channel1', { offset: 0, rate: 1.08 });
    capture(t.block, 100);
    const st = (t.e as unknown as { samplePlayback: Map<string, { position: number }> }).samplePlayback.get('channel1')!;
    expect(st.position).toBeCloseTo(100 * BLOCK * 1.08, 3);
  });

  it('Key Lock aus: bitgleich zum bisherigen Pfad (auch nach Ein/Aus)', () => {
    const a = setup(true);
    const b = setup(true);
    a.e.triggerSample('channel1', { offset: 0.1, rate: 1.05 });
    b.e.triggerSample('channel1', { offset: 0.1, rate: 1.05 });
    b.e.setSampleKeyLock('channel1', false);
    for (let i = 0; i < 50; i++) expect(Array.from(b.block())).toEqual(Array.from(a.block()));
  });

  it('Umschalten während der Wiedergabe: kein NaN, kein Klick', () => {
    const t = setup();
    t.e.triggerSample('channel1', { offset: 0, rate: 1.08 });
    const parts: Float32Array[] = [];
    for (let k = 0; k < 6; k++) {
      t.e.setSampleKeyLock('channel1', k % 2 === 0);
      parts.push(capture(t.block, 40));
    }
    t.e.setSampleRate('channel1', 1); // Rate 1 mit Key Lock: Überblendung zurück auf Normalpfad
    parts.push(capture(t.block, 40));
    let prev = parts[0][0];
    let maxStep = 0;
    let peak = 0;
    for (const p of parts) for (let i = 0; i < p.length; i++) {
      expect(Number.isFinite(p[i])).toBe(true);
      maxStep = Math.max(maxStep, Math.abs(p[i] - prev));
      peak = Math.max(peak, Math.abs(p[i]));
      prev = p[i];
    }
    // Größter Schritt eines 440-Hz-Sinus mit 0,5: 2π·440/48000·0,5 ≈ 0,029.
    expect(maxStep).toBeLessThan(0.06);
    expect(peak).toBeLessThan(0.6);
  });

  it('keine Allokation im Render-Pfad', () => {
    const t = setup();
    t.e.setSampleKeyLock('channel1', true);
    t.e.triggerSample('channel1', { offset: 0, rate: 0.92 });
    const first = t.block();
    for (let i = 0; i < 100; i++) expect(t.block()).toBe(first);
    const srcText = readFileSync(new URL('../src/core/audio/live/keyLockStretcher.ts', import.meta.url), 'utf8');
    const cls = srcText.slice(srcText.indexOf('export class KeyLockStretcher'));
    expect(cls).not.toMatch(/\bnew\s|\[\s*\]|\{\s*\}|\.slice\(|\.map\(/);
  });

  it('Latenz ehrlich: keine Pufferung, Anzeige ohne Halbtonverschiebung', () => {
    expect(KEY_LOCK_STRETCH_LATENCY_SAMPLES).toBe(0);
    expect(KEY_LOCK_STRETCH_AVAILABLE).toBe(true);
    expect(deckSemitoneShift(1.08, true)).toBe(0);
  });
});

describe('F2 Key Lock mit Rubber Band (R3, WASM)', () => {
  let rb: RubberBandExports;
  beforeAll(async () => {
    const bytes = readFileSync(new URL('../node_modules/rubberband-wasm/dist/rubberband.wasm', import.meta.url));
    rb = await instantiateRubberBand(await WebAssembly.compile(bytes));
  });

  for (const rate of [0.92, 1.08]) {
    it(`Rate ${rate}: Tonhöhe bleibt (±5 Cent), Rubber Band aktiv`, () => {
      const on = setup(false, rb);
      on.e.setSampleKeyLock('channel1', true);
      expect(on.e.keyLockEngineLatency()).toBeGreaterThan(0);
      on.e.triggerSample('channel1', { offset: 0, rate });
      const y = capture(on.block, 400);
      for (const v of y) expect(Number.isFinite(v)).toBe(true);
      expect(Math.abs(cents(fundamental(y)))).toBeLessThan(5);
    });
  }

  for (const rate of [0.92, 1.08]) {
    it(`Rate ${rate}: Latenz per Vorauslesen ausgeglichen – gehörte = angezeigte Position (±2 ms)`, () => {
      // Kurzer Ton-Burst bei Quellsekunde 1,0; Start bei 0,5 s. Erwartet: Burst-Mitte
      // dort, wo die Deck-Position 1,0 s überschreitet.
      const e = new V2SinkEngine(SR, BLOCK);
      e.setKeyLockRubberBand(rb);
      const n = SR * 3;
      const src = new Float32Array(n);
      const at0 = SR;
      const len = 480;
      for (let i = 0; i < len; i++) src[at0 + i] = Math.sin((2 * Math.PI * 1000 * i) / SR) * Math.sin((Math.PI * i) / len);
      e.setSampleBuffer('channel1', src, null, SR);
      e.setSampleKeyLock('channel1', true);
      e.triggerSample('channel1', { offset: 0.5, rate });
      const outL = new Float32Array(BLOCK);
      const priv = e as unknown as { samplePlayback: Map<string, unknown>; renderSampleBlock: Render };
      const state = priv.samplePlayback.get('channel1')!;
      const y = capture(() => priv.renderSampleBlock.call(e, state, outL, null, [outL], [outL, outL], BLOCK, SR)[0], 250);
      let num = 0;
      let den = 0;
      for (let i = 0; i < y.length; i++) { num += i * y[i] * y[i]; den += y[i] * y[i]; }
      const heard = num / den;
      const expected = (at0 + len / 2 - 0.5 * SR) / rate;
      expect(Math.abs(heard - expected)).toBeLessThan(0.002 * SR);
    });
  }

  it('Key Lock aus / Rate 1: bitgleich zum Resampling, auch mit geladenem Rubber Band', () => {
    const a = setup(true);
    const b = setup(true, rb);
    a.e.triggerSample('channel1', { offset: 0.1, rate: 1.05 });
    b.e.triggerSample('channel1', { offset: 0.1, rate: 1.05 });
    for (let i = 0; i < 30; i++) expect(Array.from(b.block())).toEqual(Array.from(a.block()));
    const c = setup(true);
    const d = setup(true, rb);
    c.e.triggerSample('channel1', { offset: 0.1, rate: 1 });
    d.e.setSampleKeyLock('channel1', true);
    d.e.triggerSample('channel1', { offset: 0.1, rate: 1 });
    for (let i = 0; i < 30; i++) expect(Array.from(d.block())).toEqual(Array.from(c.block()));
  });

  it('keine Allokation im Render-Pfad (WASM-Speicher wächst nicht, Ausgabepuffer stabil)', () => {
    const t = setup(true, rb);
    t.e.setSampleKeyLock('channel1', true);
    t.e.triggerSample('channel1', { offset: 0, rate: 0.92 });
    const first = t.block();
    const mem = rb.memory.buffer.byteLength;
    for (let i = 0; i < 300; i++) expect(t.block()).toBe(first);
    expect(rb.memory.buffer.byteLength).toBe(mem);
    const srcText = readFileSync(new URL('../src/core/audio/live/rubberBandKeyLock.ts', import.meta.url), 'utf8');
    const cls = srcText.slice(srcText.indexOf('  private feed('), srcText.indexOf('  /** Idempotent'));
    // Einzige erlaubte Stelle: Ansicht nach WASM-Speicherwachstum (siehe Kopf).
    expect(cls.match(/\bnew\s/g)?.length ?? 0).toBe(0);
    expect(cls).not.toMatch(/\[\s*\]|\.slice\(|\.map\(/);
  });
});
