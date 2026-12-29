import { describe, expect, it } from 'vitest';
import { DROP_PROFILES } from '../src/core/drop/types/DropProfile';
import { keyShift, padSoundOf, planBars, proposeDrops, roughGrid, sourceEntry, type TrackFacts } from '../src/core/drop/dropPlanner';
import { nextPhrase, refineGrid, renderOverlay, renderPad, renderSplit, runSliced, tempoRatio, type Pcm } from '../src/core/drop/dropRender';
import { SPLIT_STYLES, sanitizeDropPlan, type DeskNow } from '../src/core/session/djHandoff';

const RATE = 12_000;
const run = <T,>(g: Generator<void, T, void>): T => { for (;;) { const s = g.next(); if (s.done) return s.value; } };

/** Lied mit Klick je Schlag und leisem Dauerton. */
function song(bpm: number, seconds: number, first = 0.1, hz = 220, click = 1, RATE = 12_000): Pcm {
  const left = new Float32Array(Math.round(seconds * RATE));
  for (let i = 0; i < left.length; i++) left[i] = 0.12 * Math.sin((2 * Math.PI * hz * i) / RATE);
  for (let b = 0; ; b++) {
    const at = Math.round((first + (b * 60) / bpm) * RATE);
    if (at >= left.length) break;
    for (let i = 0; i < 60 && at + i < left.length; i++) left[at + i] += click * 0.7 * Math.exp(-i / 12) * (i % 2 ? -1 : 1);
  }
  return { left, right: null, sampleRate: RATE };
}
const facts = (bpm: number, camelot: string, duration = 200): TrackFacts => ({ bpm, camelot, duration, beats: [0.1], peaks: Array.from({ length: 512 }, (_, i) => (i < 256 ? 80 : 240)) });
/** Stärkste Frequenz (Hz) eines Abschnitts per Goertzel-Suche. */
function pitchOf(x: Float32Array, rate: number, lo: number, hi: number): number {
  let best = 0, top = -1;
  for (let hz = lo; hz <= hi; hz += 0.5) {
    let re = 0, im = 0;
    for (let i = 0; i < x.length; i++) { const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / x.length); re += w * x[i] * Math.cos((2 * Math.PI * hz * i) / rate); im += w * x[i] * Math.sin((2 * Math.PI * hz * i) / rate); }
    if (re * re + im * im > top) { top = re * re + im * im; best = hz; }
  }
  return best;
}

describe('dropMONK: Ton', () => {
  it('schärft ein ungenaues Raster auf unter 2 ms nach', () => {
    const pcm = song(126, 90, 0.413);
    const g = refineGrid(pcm, { bpm: 126.2, first: 0.392 });
    for (const beat of [0, 60, 150]) expect(Math.abs(g.first + (beat * 60) / g.bpm - (0.413 + (beat * 60) / 126))).toBeLessThan(0.002);
  });

  it('setzt am Taktgruppen-Anfang ein und lässt Vorlauf', () => {
    expect(nextPhrase({ bpm: 120, first: 0.1 }, 0, 3)).toBeCloseTo(8.1, 6);
    expect(nextPhrase({ bpm: 120, first: 0.1 }, 7, 3)).toBeCloseTo(16.1, 6);
  });

  it('Teilung: jeder Stil klingt anders, Drop-Einsatz auf den Schlag, danach das Original im Takt', () => {
    const title = song(120, 60), grid = { bpm: 120, first: 0.1 };
    const renders = SPLIT_STYLES.map((style) => run(renderSplit({ title, grid, start: 8.1, style, buildBars: 2, dropBars: 2, root: 55, seed: 7 })));
    for (const p of renders) {
      expect(p.at).toBe(Math.round(8.1 * RATE));
      expect(p.left.length).toBe(8 * RATE);
      // Ränder = Original: davor und danach läuft das Lied ohne Sprung.
      expect(p.left[0]).toBeCloseTo(title.left[p.at], 6);
      expect(p.left.at(-1)).toBeCloseTo(title.left[p.at + p.left.length - 1], 6);
      expect(p.left.every(Number.isFinite)).toBe(true);
      const power = (from: number, to: number) => p.left.subarray(from * RATE, to * RATE).reduce((s, v) => s + v * v, 0) / ((to - from) * RATE);
      // Schnitt vor dem Drop ist still, der Drop selbst nicht.
      expect(power(3.7, 3.98)).toBeLessThan(power(4, 4.25) / 20);
      let first = 4 * RATE - 200;
      while (Math.abs(p.left[first]) < 0.05) first++;
      expect(Math.abs(first - 4 * RATE)).toBeLessThan(RATE * 0.003);
    }
    for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) {
      let diff = 0;
      for (let i = 0; i < renders[a].left.length; i++) diff += (renders[a].left[i] - renders[b].left[i]) ** 2;
      expect(Math.sqrt(diff / renders[a].left.length)).toBeGreaterThan(0.02);
    }
    const again = run(renderSplit({ title, grid, start: 8.1, style: 'riser', buildBars: 2, dropBars: 2, root: 55, seed: 7 }));
    expect(again.left).toEqual(renders[0].left);
  });

  it('Überlagerung: Spur läuft im Tempo des Titels und in der gewünschten Tonhöhe', () => {
    // Titel fast stumm, damit die Schläge der Spur messbar sind.
    const RATE = 48_000;
    const title = song(120, 30, 0.1, 100, 0, RATE), source = song(128, 30, 0.05, 1000, 1, RATE);
    title.left.forEach((v, i) => { title.left[i] = v * 0.5; });
    const p = run(renderOverlay({ title, grid: { bpm: 120, first: 0.1 }, start: 8.1, bars: 4, source, sourceGrid: { bpm: 128, first: 0.05 }, sourceStart: 0.05, semitones: 2, seed: 3 }));
    expect(p.left.length).toBe(Math.round(5 * 2 * RATE));
    // Hörbare Schläge ab Schlag 2 des Einsatzes: Abstand 0,5 s (120 BPM), nicht 0,469 s (128 BPM).
    const onsets: number[] = [];
    for (let beat = 1; beat < 10; beat++) {
      const centre = (2 + beat * 0.5) * RATE;
      let best = 0, at = 0;
      for (let i = Math.round(centre - 0.02 * RATE); i < centre + 0.03 * RATE; i++) { const d = Math.abs(p.left[i] - p.left[i - 1]); if (d > best) { best = d; at = i; } }
      onsets.push((at - centre) / RATE);
    }
    for (const o of onsets) expect(Math.abs(o)).toBeLessThan(0.007);
    const tone = pitchOf(p.left.subarray(Math.round(2.55 * RATE), Math.round(2.95 * RATE)), RATE, 950, 1300);
    expect(12 * Math.log2(tone / 1000)).toBeGreaterThan(1.7);
    expect(12 * Math.log2(tone / 1000)).toBeLessThan(2.3);
    expect(tempoRatio(70, 140)).toBe(1);
  });

  it('Pad: PITCH ändert die Tonhöhe, die Länge bleibt ganze Takte; LEVEL und LENGTH wirken', () => {
    const base = { sound: { name: 'x', category: 'custom' as const, curves: [], bars: 1 }, bpm: 120, level: 1, length: 1, loop: true, seed: 1, sampleRate: RATE };
    const audio: Pcm = { left: Float32Array.from({ length: 4 * RATE }, (_, i) => 0.4 * Math.sin((2 * Math.PI * 440 * i) / RATE)), right: null, sampleRate: RATE };
    const at = (pitch: number, extra = {}) => run(renderPad({ ...base, audio, pitch, ...extra }));
    for (const st of [0, 2, -2]) {
      const pcm = at(st);
      expect(pcm.left.length).toBe(4 * RATE);
      const hz = pitchOf(pcm.left.subarray(RATE, 2 * RATE), RATE, 360, 520);
      expect(Math.abs(12 * Math.log2(hz / 440) - st)).toBeLessThan(0.15);
    }
    const synth = (pitch: number) => run(renderPad({ ...base, pitch, sound: { ...base.sound, category: 'breakdown' } }));
    const low = pitchOf(synth(-2).left.subarray(3000, 11_000), RATE, 85, 135), high = pitchOf(synth(2).left.subarray(3000, 11_000), RATE, 85, 135);
    expect(12 * Math.log2(high / low)).toBeCloseTo(4, 0);
    const energy = (p: Pcm) => p.left.reduce((s, v) => s + v * v, 0);
    expect(energy(at(0, { level: 0.5 })) / energy(at(0))).toBeCloseTo(0.25, 2);
    const half = at(0, { length: 0.5 });
    expect(half.left.length).toBe(4 * RATE);
    expect(half.left.subarray(2 * RATE + 1).every((v) => v === 0)).toBe(true);
  });

  it('alle eingebauten Pads klingen und unterscheiden sich', () => {
    const seen = new Set<string>();
    for (const profile of DROP_PROFILES) {
      const sound = padSoundOf(profile, 126);
      expect(sanitizeDropPlan({ kind: 'pad', seed: 1, bpm: 126, sound, pitch: 0, level: 1, length: 1, loop: false, quantizeBeats: 4 })).not.toBeNull();
      const p = run(renderPad({ sound, bpm: 126, pitch: 0, level: 1, length: 1, loop: false, seed: 1, sampleRate: RATE }));
      const rms = Math.sqrt(p.left.reduce((s, v) => s + v * v, 0) / p.left.length);
      expect(rms).toBeGreaterThan(0.02);
      seen.add(rms.toFixed(6));
    }
    expect(seen.size).toBe(DROP_PROFILES.length);
  });

  it('rechnet häppchenweise mit demselben Ergebnis', async () => {
    const o = { title: song(120, 30), grid: { bpm: 120, first: 0.1 }, start: 8.1, style: 'break' as const, buildBars: 1, dropBars: 1, root: 55, seed: 9 };
    expect((await runSliced(renderSplit(o))).left).toEqual(run(renderSplit(o)).left);
  });
});

describe('dropMONK: Vorschläge ohne KI', () => {
  const desk = (over: Partial<DeskNow> = {}): DeskNow => ({ by: 'dj', at: 1000, bpm: 126, titles: [
    { channel: 0, url: '/a', name: 'A', playing: true, position: 20, rate: 1 }, { channel: 3, url: '/b', name: 'B', playing: false, position: 0, rate: 1 },
  ], ...over });
  const lookup = (map: Record<string, TrackFacts>) => (url: string) => map[url] ?? null;
  const both = lookup({ '/a': facts(126, '8A'), '/b': facts(124, '9A'), '/stem': facts(63, '8B'), '/fremd': facts(126, '2B'), '/schnell': facts(170, '8A') });

  it('mehrere verschiedene Vorschläge beider Arten, gleich bei gleichem Startwert', () => {
    const a = proposeDrops({ desk: desk(), now: 1000, facts: both, seed: 5 });
    expect(a).toHaveLength(4);
    expect(new Set(a.map((d) => JSON.stringify(d.plan))).size).toBe(4);
    expect(a.some((d) => d.plan.kind === 'overlay')).toBe(true);
    expect(new Set(a.flatMap((d) => (d.plan.kind === 'split' ? [d.plan.style] : []))).size).toBe(a.filter((d) => d.plan.kind === 'split').length);
    expect(proposeDrops({ desk: desk(), now: 1000, facts: both, seed: 5 })).toEqual(a);
    expect(proposeDrops({ desk: desk(), now: 1000, facts: both, seed: 6 })).not.toEqual(a);
    for (const d of a) expect(sanitizeDropPlan(d.plan)).toEqual(d.plan);
  });

  it('nimmt Spuren der Bibliothek nur, wenn Tempo und Tonart passen', () => {
    const library = ['/stem', '/fremd', '/schnell', '/ohne-analyse'].map((url) => ({ url, name: url }));
    const single = desk(); single.titles.length = 1;
    const picked = new Set(Array.from({ length: 20 }, (_, seed) => proposeDrops({ desk: single, now: 1000, facts: both, library, seed })).flat()
      .flatMap((d) => (d.plan.kind === 'overlay' ? [d.plan.source.url] : [])));
    expect([...picked]).toEqual(['/stem']);
    expect(keyShift(facts(126, '8A'), facts(126, '2B'))).toBeNull();
  });

  it('schlägt nichts vor, wenn nichts läuft, das Tempo fehlt oder das Lied gleich endet', () => {
    expect(proposeDrops({ desk: null, now: 0, facts: both, seed: 1 })).toEqual([]);
    const paused = desk(); paused.titles[0].playing = false;
    expect(proposeDrops({ desk: paused, now: 1000, facts: both, seed: 1 })).toEqual([]);
    expect(proposeDrops({ desk: desk(), now: 1000, facts: () => null, seed: 1 })).toEqual([]);
    expect(proposeDrops({ desk: desk(), now: 1000, facts: lookup({ '/a': { ...facts(126, '8A'), bpmConfidence: 0 } }), seed: 1 })).toEqual([]);
    expect(proposeDrops({ desk: desk(), now: 1000 + 165_000, facts: both, seed: 1 })).toEqual([]);
  });

  it('passt immer noch ins Lied und wählt die laute Stelle der Spur', () => {
    for (let s = 0; s < 30; s++) for (const d of proposeDrops({ desk: desk(), now: 1000 + s * 5000, facts: both, seed: s })) {
      const start = nextPhrase({ bpm: 126, first: 0.1 }, 20 + s * 5, 3);
      expect(start + (planBars(d.plan) * 240) / 126).toBeLessThan(200);
    }
    const f = facts(126, '8A');
    for (let s = 0; s < 3; s++) expect(sourceEntry(f, roughGrid(f)!, 8, s)).toBeGreaterThan(95);
  });
});
