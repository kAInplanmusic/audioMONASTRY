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

  /** Deck-Stimme mit kurzen Anschlägen an den Quellstellen `bursts` (s); gehörte Zeiten je Anschlag. */
  function deckRun(bursts: number[], seconds: number, start: number, script: (t: number, e: V2SinkEngine) => void, exports: RubberBandExports | null = rb) {
    const e = new V2SinkEngine(SR, BLOCK);
    if (exports) e.setKeyLockRubberBand(exports);
    const src = new Float32Array(SR * 40);
    const len = 480;
    for (const b of bursts) for (let i = 0; i < len; i++) src[Math.round(b * SR) - len / 2 + i] = Math.sin((2 * Math.PI * 1000 * i) / SR) * Math.sin((Math.PI * i) / len);
    e.setSampleBuffer('channel1', src, null, SR);
    e.setDeckKeyLock(0, true);
    e.triggerDeck(0, 'channel1', { offset: start, rate: 1.08 });
    const priv = e as unknown as { deckVoices: { state: { position: number; rate: number }; outL: Float32Array }[]; renderSampleBlock: Render };
    const slot = priv.deckVoices[0];
    const blocks = Math.round((seconds * SR) / BLOCK);
    const y = new Float32Array(blocks * BLOCK);
    const shown = new Float64Array(blocks * BLOCK);
    for (let b = 0; b < blocks; b++) {
      script((b * BLOCK) / SR, e);
      y.set(priv.renderSampleBlock.call(e, slot.state, slot.outL, null, [slot.outL], [slot.outL, slot.outL], BLOCK, SR)[0], b * BLOCK);
      for (let i = 0; i < BLOCK; i++) shown[b * BLOCK + i] = (slot.state.position - (BLOCK - i) * slot.state.rate) / SR;
    }
    // Schwerpunkt jedes gehörten Anschlags und die dazu angezeigte Stelle.
    const heard: { at: number; shown: number }[] = [];
    for (let i = 0; i < y.length; i++) {
      if (Math.abs(y[i]) < 0.1) continue;
      let num = 0;
      let den = 0;
      const from = Math.max(0, i - 480);
      for (let k = from; k < Math.min(y.length, i + 1440); k++) { num += k * y[k] * y[k]; den += y[k] * y[k]; }
      const c = Math.round(num / den);
      heard.push({ at: c / SR, shown: shown[c] });
      i = from + 2400;
    }
    return heard;
  }

  it('Pitch-Fader-Sprung +8 % → −8 %: gehörte Stelle kehrt zur Anzeige zurück (±2 ms, vorher dauerhaft 7,7 ms)', () => {
    const heard = deckRun([6], 6.5, 0.5, (t, e) => { if (t >= 2) e.setDeckRate(0, 0.92); });
    expect(heard).toHaveLength(1);
    expect(Math.abs(heard[0].shown - 6)).toBeLessThan(0.002);
  });

  it('Scratch über den ganzen Ratenbereich: danach stimmt die Stelle wieder (±2 ms, vorher rund 180 ms)', () => {
    const heard = deckRun([8], 9, 0.5, (t, e) => {
      e.setDeckRate(0, t < 0.5 || t >= 2.5 ? 1.05 : Math.floor(t / 0.1) % 2 ? 0.25 : 3);
    });
    expect(heard.length).toBeGreaterThan(0);
    expect(Math.abs(heard[heard.length - 1].shown - 8)).toBeLessThan(0.002);
  });

  it('Loop mit Key Lock: kein Weglaufen über viele Umläufe, nach dem Verlassen geht es am Loop-Ende weiter', () => {
    // Loop 2,0–2,5 s; Anschlag im Loop bei 2,25 s, einer kurz hinter dem Ende bei 3,5 s.
    const heard = deckRun([2.25, 3.5], 14.5, 1, (t, e) => {
      if (t < 0.5) e.setDeckLoop(0, { start: 2, end: 2.5 });
      else if (t >= 12) e.setDeckLoop(0, null);
    });
    const inLoop = heard.filter((h) => h.shown < 2.5);
    expect(inLoop.length).toBeGreaterThan(20);
    for (const h of inLoop) expect(Math.abs(h.shown - 2.25)).toBeLessThan(0.002);
    const after = heard.filter((h) => h.shown >= 2.5);
    expect(after).toHaveLength(1);
    expect(Math.abs(after[0].shown - 3.5)).toBeLessThan(0.002);
  });

  it('Loop Out am Abspielkopf: sofort an der Loop-Stelle, nichts von hinter dem Ende', () => {
    const heard = deckRun([2.2, 3.02], 4, 1, (t, e) => { if (t > 1.85) e.setDeckLoop(0, { start: 2, end: 2.99 }); });
    for (const h of heard) expect(Math.abs(h.shown - 2.2)).toBeLessThan(0.006);
    expect(heard.length).toBeGreaterThan(1);
  });

  it('schnelles Umschalten, Sprünge und Loops: keine Lastspitze, kein Klick, zuletzt gilt der letzte Wunsch', () => {
    // Zählt die teuren Rechenschritte von Rubber Band (Ausgabe wächst) je Render-Block.
    let hops = 0;
    const counting = { ...rb, rb_process: (st: number, input: number, n: number, final: number) => {
      const before = rb.rb_available(st);
      rb.rb_process(st, input, n, final);
      if (rb.rb_available(st) > before) hops++;
    } } as RubberBandExports;
    const t = setup(false, counting);
    t.e.setSampleKeyLock('channel1', true);
    t.e.triggerSample('channel1', { offset: 0, rate: 1.08 });
    let maxHops = 0;
    let maxStep = 0;
    let prev = 0;
    const run = (blocks: number, each: (b: number) => void) => {
      for (let b = 0; b < blocks; b++) {
        each(b);
        hops = 0;
        const y = t.block();
        maxHops = Math.max(maxHops, hops);
        for (let i = 0; i < BLOCK; i++) { maxStep = Math.max(maxStep, Math.abs(y[i] - prev)); prev = y[i]; }
      }
    };
    run(60, () => undefined);
    run(40, (b) => t.e.setSampleKeyLock('channel1', b % 2 === 1)); // jeder Block (2,7 ms)
    run(120, (b) => { if (b % 4 === 0) t.e.setSampleKeyLock('channel1', b % 8 === 4); }); // ≈ alle 10 ms
    t.e.setSampleKeyLock('channel1', true);
    run(60, () => undefined);
    expect(maxStep).toBeLessThan(0.06); // Sinus 440 Hz, 0,5: 0,029
    run(20, (b) => { if (b % 5 === 0) t.e.triggerSample('channel1', { offset: b / 10, rate: 1.08 }); });
    expect(maxHops).toBeLessThanOrEqual(2); // vorher 9 in einem Block (9 ms bei 2,7 ms Budget)
    expect(Math.abs(cents(fundamental(capture(t.block, 300))))).toBeLessThan(5);
  });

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

describe('F2 Key Lock bei 96 kHz (WSOLA als Hauptweg, Betreiber 2026-12-28)', () => {
  let rb: RubberBandExports;
  beforeAll(async () => {
    const bytes = readFileSync(new URL('../node_modules/rubberband-wasm/dist/rubberband.wasm', import.meta.url));
    rb = await instantiateRubberBand(await WebAssembly.compile(bytes));
  });
  const HI = 96_000;
  /** Tonhöhe (Hz) der Deck-Stimme aus der Phasendrehung gegen `f`, 1 s Einschwingen, 2 s Messung. */
  function heardPitch(f: number, sourceRate: number, rate: number): number {
    const e = new V2SinkEngine(HI, BLOCK);
    e.setKeyLockRubberBand(rb);
    expect(e.keyLockEngineLatency()).toBe(0);
    const src = new Float32Array(sourceRate * 4);
    for (let i = 0; i < src.length; i++) src[i] = 0.5 * Math.sin((2 * Math.PI * f * i) / sourceRate);
    e.setSampleBuffer('channel1', src, null, sourceRate);
    e.setSampleKeyLock('channel1', true);
    expect(e.keyLockEngineLatency()).toBe(0); // Rubber Band bleibt über 64 kHz aus
    e.triggerSample('channel1', { offset: 0, rate });
    const outL = new Float32Array(BLOCK);
    const priv = e as unknown as { samplePlayback: Map<string, unknown>; renderSampleBlock: Render };
    const state = priv.samplePlayback.get('channel1')!;
    const y = capture(() => priv.renderSampleBlock.call(e, state, outL, null, [outL], [outL, outL], BLOCK, HI)[0], (HI * 3) / BLOCK);
    const win = HI / 10;
    let phase = 0, last = 0, turned = 0;
    for (let w = 0; w < 20; w++) {
      let re = 0, im = 0;
      for (let i = 0; i < win; i++) {
        const t = HI + w * win + i, a = (2 * Math.PI * f * t) / HI;
        re += y[t] * Math.cos(a); im += y[t] * Math.sin(a);
      }
      phase = Math.atan2(re, im);
      if (w > 0) { let d = phase - last; d -= 2 * Math.PI * Math.round(d / (2 * Math.PI)); turned += d; }
      last = phase;
    }
    return f + turned / (2 * Math.PI) / 1.9;
  }

  for (const sourceRate of [48_000, 96_000]) for (const f of [45, 60, 110, 440]) {
    it(`${f} Hz aus einer ${sourceRate / 1000}-kHz-Datei bleibt bei ±6 % Tempo auf der Tonhöhe (±5 Cent)`, () => {
      for (const rate of [0.94, 1.06]) expect(Math.abs(1200 * Math.log2(heardPitch(f, sourceRate, rate) / f)), `Rate ${rate}`).toBeLessThan(5);
    });
  }
});
