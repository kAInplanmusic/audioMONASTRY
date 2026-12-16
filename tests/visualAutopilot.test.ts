import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { VisualAutopilot } from '../src/core/visual/autopilot';
import { ClipRepeat, STUTTER_DIVISIONS, coupledRate, createClipAction } from '../src/core/visual/clipRepeat';
import { BLEND_MODES, MAX_GHOST_OPACITY, blendChannel, blendIndex, createLayerFrame, layerFrame, planLayer } from '../src/core/visual/layerBlend';
import { MAX_WAIT_S, MIN_HOLD_S, PhaseDetector, STATE_TO_PHASE } from '../src/core/visual/phaseDetector';
import { MAX_OPACITY, MAX_SLEW_PER_S, MIN_GAP_S, TextLayerController, layoutText, sanitizeText } from '../src/core/visual/textLayer';
import { camelotFromAnalysis } from '../src/core/mixer/deckKey';
import { applyPalette, averageRgb, derivePalette, keyHue, parseKey } from '../src/core/visual/visPalette';
import { LFO_BARS, MOD_SOURCES, ModulatorBank, lfoValue, planModulation } from '../src/core/visual/visModulation';
import { PHASES, phaseById } from '../src/core/visual/visPhases';
import { VISUAL_PRESETS } from '../src/core/visual/visualPresets';
import { IDLE_AUDIO_FEATURES, type AudioFeatures } from '../src/core/visual/types';
import { EFFECT_IDS } from '../src/core/visual/effects/registry';

const BPM = 128;
const feat = (t: number, over: Partial<AudioFeatures> = {}): AudioFeatures => ({
  ...IDLE_AUDIO_FEATURES, bpm: BPM, bass: 0.5, mid: 0.5, treble: 0.4, rms: 0.5, energy: 0.5, onset: 0,
  beatPhase: (t * BPM / 60) % 1, barPhase: (t * BPM / 240) % 1, ...over,
});

describe('V8.1 Parameter-Modulation', () => {
  it('plans are deterministic per seed/effect/phase and differ between seeds and phases', () => {
    expect(planModulation(7, 'bloom', 'peak', '1')).toEqual(planModulation(7, 'bloom', 'peak', '1'));
    const seeds = new Set(Array.from({ length: 20 }, (_, s) => JSON.stringify(planModulation(s, 'bloom', 'peak', '1'))));
    expect(seeds.size).toBeGreaterThan(15);
    expect(planModulation(7, 'bloom', 'peak', '1')).not.toEqual(planModulation(7, 'bloom', 'release', '1'));
  });

  it('keeps every plan inside its limits and uses all sources, LFO lengths 1/4..4 bars', () => {
    const sources = new Set<string>();
    const bars = new Set<number>();
    for (const id of EFFECT_IDS) for (const phase of PHASES) for (let seed = 0; seed < 6; seed++) {
      const p = planModulation(seed, id, phase.id, String(seed));
      expect(p.lo).toBeGreaterThan(0);
      expect(p.hi).toBeLessThanOrEqual(1);
      expect(p.hi).toBeGreaterThan(p.lo);
      expect(p.envWeight + p.lfoWeight).toBeLessThanOrEqual(1.0000001);
      expect(p.attackS).toBeGreaterThan(0);
      expect(p.releaseS).toBeGreaterThan(p.attackS * 0.5);
      expect(LFO_BARS).toContain(p.lfoBars);
      sources.add(p.source);
      bars.add(p.lfoBars);
    }
    expect([...sources].sort()).toEqual([...MOD_SOURCES].sort());
    expect(Math.min(...bars)).toBe(0.25);
    expect(Math.max(...bars)).toBe(4);
  });

  it('LFO is periodic in bars, bounded 0..1, and smooth noise varies between cycles', () => {
    for (const shape of ['sine', 'tri', 'smooth'] as const) {
      for (let x = 0; x < 8; x += 0.37) {
        const v = lfoValue(shape, 2, 0.3, x, 5, 'a');
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    }
    expect(lfoValue('sine', 2, 0.3, 1.1, 5, 'a')).toBeCloseTo(lfoValue('sine', 2, 0.3, 3.1, 5, 'a'), 9);
    expect(lfoValue('smooth', 1, 0, 0.5, 5, 'a')).not.toBeCloseTo(lfoValue('smooth', 1, 0, 1.5, 5, 'a'), 3);
  });

  it('envelope attacks faster than it releases and the amount stays in [lo,hi]; same seed = same run', () => {
    const run = (seed: number) => {
      const bank = new ModulatorBank(seed);
      const out: number[] = [];
      for (let i = 0; i < 600; i++) {
        const t = i / 60;
        const f = feat(t, { bass: i % 120 < 30 ? 1 : 0, mid: i % 120 < 30 ? 1 : 0, treble: i % 120 < 30 ? 1 : 0, onset: i % 120 < 30 ? 1 : 0 });
        const dt = bank.begin(f, t);
        const plan = bank.plan('glitch', 'peak', '0');
        const a = bank.amount('glitch', f, dt);
        expect(a).toBeGreaterThanOrEqual(plan.lo - 1e-9);
        expect(a).toBeLessThanOrEqual(plan.hi + 1e-9);
        out.push(a);
      }
      return out;
    };
    expect(run(3)).toEqual(run(3));
    expect(run(3)).not.toEqual(run(4));
    const p = planModulation(3, 'glitch', 'peak', '0');
    expect(p.attackS).toBeLessThan(p.releaseS);
  });
});

describe('V8.2 Mischmodi und Deckkraft', () => {
  it('implements the five modes (reference of the shader formulas)', () => {
    expect(blendChannel('add', 0.7, 0.6)).toBe(1);
    expect(blendChannel('screen', 0.5, 0.5)).toBeCloseTo(0.75);
    expect(blendChannel('multiply', 0.5, 0.4)).toBeCloseTo(0.2);
    expect(blendChannel('difference', 0.2, 0.7)).toBeCloseTo(0.5);
    expect(blendChannel('overlay', 0.25, 0.5)).toBeCloseTo(0.25);
    expect(blendChannel('overlay', 0.75, 0.5)).toBeCloseTo(0.75);
    expect(blendChannel('normal', 0.3, 0.9)).toBe(0.9);
    for (const mode of BLEND_MODES) for (const b of [0, 0.3, 0.5, 1]) for (const a of [0, 0.4, 1]) {
      const v = blendChannel(mode, b, a);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
    }
  });

  it('shader (mediaFx) carries the same formulas and mode order', () => {
    const src = readFileSync('src/core/visual/mediaFx.ts', 'utf8');
    for (const f of ['min(b + a, 1.0)', '1.0 - (1.0 - b) * (1.0 - a)', 'b * a', 'abs(b - a)', '2.0 * b * a', 'u_topOp', 'u_blend']) expect(src).toContain(f);
    expect(BLEND_MODES.map(blendIndex)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('plans are seeded, not constant (ghost layer only sometimes), opacity limited', () => {
    expect(planLayer(9, '3|peak', 'peak')).toEqual(planLayer(9, '3|peak', 'peak'));
    for (const phase of PHASES) {
      const plans = Array.from({ length: 300 }, (_, i) => planLayer(11, String(i), phase.id));
      const ghost = plans.filter((p) => p.ghost).length / plans.length;
      expect(ghost).toBeGreaterThan(0.05);
      expect(ghost).toBeLessThan(0.8);
      for (const p of plans) {
        expect(p.opacity).toBeGreaterThan(0);
        expect(p.opacity).toBeLessThanOrEqual(MAX_GHOST_OPACITY);
        if (!p.ghost) expect(p.mode).toBe('normal');
      }
    }
    const modes = new Set(Array.from({ length: 300 }, (_, i) => planLayer(1, String(i), 'peak')).filter((p) => p.ghost).map((p) => p.mode));
    expect(modes.size).toBeGreaterThanOrEqual(4);
  });

  it('crossfade stays normal (no jump at the cut); the ghost layer ramps in afterwards, bounded', () => {
    const plan = { ghost: true, mode: 'difference' as const, opacity: 0.5 };
    const o = createLayerFrame();
    layerFrame(plan, 0, 0, 0, o);
    expect([o.mode, o.topOpacity]).toEqual(['normal', 1]);
    layerFrame(plan, 0.5, 0.2, 0, o);
    expect([o.mode, o.topOpacity]).toEqual(['normal', 0.5]);
    layerFrame(plan, 1, 0, 0, o);
    expect(o.topOpacity).toBe(0);
    let last = 0;
    for (let s = 0; s <= 3; s += 0.1) {
      layerFrame(plan, 1, s, 1, o);
      expect(o.mode).toBe('difference');
      expect(o.topOpacity).toBeGreaterThanOrEqual(last - 1e-12);
      expect(o.topOpacity).toBeLessThanOrEqual(MAX_GHOST_OPACITY);
      last = o.topOpacity;
    }
    layerFrame({ ghost: false, mode: 'normal', opacity: 0.4 }, 1, 5, 1, o);
    expect([o.topOpacity, o.needsPrevious]).toEqual([0, false]);
  });
});

describe('V8.3 Phasenerkennung', () => {
  /** Zeitlinie: Groove, Breakdown 20–35 s, Drop 35–55 s, danach ruhiger Ausklang. */
  const timeline = (t: number): AudioFeatures => {
    if (t < 20) return feat(t, { bass: 0.5, energy: 0.5, rms: 0.5 });
    if (t < 35) return feat(t, { bass: 0.04, energy: 0.15, rms: 0.15, mid: 0.2, treble: 0.1 });
    if (t < 55) return feat(t, { bass: 0.95, energy: 0.95, rms: 0.9, onset: 0.7 });
    return feat(t, { bass: 0.3, energy: 0.2, rms: 0.2 });
  };
  const run = (fn: (t: number) => AudioFeatures, seconds: number) => {
    const d = new PhaseDetector();
    const changes: Array<{ t: number; state: string; phase: string; barPhase: number }> = [];
    for (let i = 0; i <= seconds * 60; i++) {
      const t = i / 60;
      const f = fn(t);
      const r = d.step(f, t);
      if (r.changed) changes.push({ t, state: r.state, phase: r.phaseId, barPhase: f.barPhase ?? 0 });
    }
    return changes;
  };

  it('detects breakdown, drop (⇒ peak) and release in order, on a bar boundary', () => {
    const changes = run(timeline, 80);
    expect(changes.map((c) => c.state)).toEqual(['breakdown', 'drop', 'release']);
    const [bd, drop, rel] = changes;
    expect(bd.t).toBeGreaterThan(20);
    expect(drop.t).toBeGreaterThanOrEqual(35);
    expect(drop.t).toBeLessThan(35 + MAX_WAIT_S + 1);
    expect(drop.phase).toBe('peak');
    expect(rel.phase).toBe('trance');
    for (const c of [bd, drop, rel]) expect(phaseById(c.phase)).toBeDefined();
    // quantisiert: der Wechsel liegt am Taktbeginn (Phase springt gerade zurück auf ~0)
    for (const c of [bd, drop]) expect(c.barPhase).toBeLessThan(0.05);
    expect(STATE_TO_PHASE.breakdown).toBe('release');
  });

  it('is deterministic', () => {
    expect(run(timeline, 80)).toEqual(run(timeline, 80));
  });

  it('hysteresis: jitter around the thresholds and single-frame spikes do not flicker', () => {
    const jitter = (t: number) => feat(t, { bass: 0.28 + 0.12 * Math.sin(t * 9), energy: 0.4 + 0.05 * Math.sin(t * 7), rms: 0.4 });
    expect(run(jitter, 120)).toEqual([]);
    const spike = (t: number) => feat(t, Math.abs(t - 30) < 0.02 ? { bass: 1, energy: 1, rms: 1, onset: 1 } : { bass: 0.4, energy: 0.4, rms: 0.4 });
    expect(run(spike, 60)).toEqual([]);
  });

  it('respects the minimum hold time between changes even for alternating music', () => {
    const alt = (t: number) => (Math.floor(t / 4) % 2 === 0
      ? feat(t, { bass: 0.04, energy: 0.15, rms: 0.15 })
      : feat(t, { bass: 0.95, energy: 0.95, rms: 0.9 }));
    const changes = run(alt, 120);
    for (let i = 1; i < changes.length; i++) {
      expect(changes[i].t - changes[i - 1].t).toBeGreaterThanOrEqual(Math.min(...Object.values(MIN_HOLD_S)) - 0.05);
    }
    expect(changes.length).toBeLessThanOrEqual(120 / 6);
  });

  it('silence never triggers a change; without phase info the wait is bounded', () => {
    expect(run(() => ({ ...IDLE_AUDIO_FEATURES, bpm: BPM }), 60)).toEqual([]);
    const noPhase = (t: number) => {
      const f = timeline(t);
      return { ...f, barPhase: undefined, beatPhase: undefined };
    };
    const c = run(noPhase, 80);
    expect(c.map((x) => x.state)).toEqual(['breakdown', 'drop', 'release']);
  });
});

describe('V8.4 Beat-Repeat, Freeze, Stutter, Clip-Tempo', () => {
  it('couples the clip tempo to the BPM within one octave and ignores unknown BPM', () => {
    expect(coupledRate(0)).toBe(1);
    expect(coupledRate(120)).toBe(1);
    expect(coupledRate(128)).toBeCloseTo(128 / 120);
    expect(coupledRate(64)).toBeCloseTo(128 / 120);
    for (let bpm = 40; bpm <= 300; bpm += 7) {
      const r = coupledRate(bpm);
      expect(r).toBeGreaterThanOrEqual(0.75 - 1e-9);
      expect(r).toBeLessThanOrEqual(1.5 + 1e-9);
    }
  });

  const simulate = (seed: number, phase: string, seconds = 240) => {
    const rep = new ClipRepeat(seed);
    const out = createClipAction();
    let pos = 0;
    let nonPlay = 0;
    const log: Array<{ t: number; mode: string; division: number; seek: number }> = [];
    const dt = 1 / 60;
    for (let i = 0; i < seconds * 60; i++) {
      const t = i * dt;
      rep.step(feat(t), t, phase, 'scene-1', pos, out);
      if (out.mode !== 'play') nonPlay += 1;
      if (Number.isFinite(out.seekTo) || out.mode !== 'play') log.push({ t, mode: out.mode, division: out.division, seek: out.seekTo });
      if (Number.isFinite(out.seekTo)) pos = out.seekTo;
      if (!out.pause) pos += dt * out.rate;
    }
    return { rep, log, duty: nonPlay / (seconds * 60) };
  };

  it('is deterministic per seed and varies between seeds', () => {
    expect(simulate(5, 'peak').log).toEqual(simulate(5, 'peak').log);
    expect(simulate(5, 'peak').log).not.toEqual(simulate(6, 'peak').log);
  });

  it('happens sometimes but never constantly; quiet phases repeat less than peaks', () => {
    let peakEvents = 0;
    let releaseEvents = 0;
    for (let seed = 0; seed < 12; seed++) {
      const peak = simulate(seed, 'peak');
      expect(peak.duty).toBeLessThan(0.34);
      peakEvents += peak.rep.events;
      releaseEvents += simulate(seed, 'release').rep.events;
    }
    expect(peakEvents).toBeGreaterThan(10);
    expect(releaseEvents).toBeLessThan(peakEvents);
  });

  it('stutter jumps back to the anchor on a 1/4, 1/8 or 1/16 grid; freeze pauses; resume re-syncs', () => {
    const divisions = new Set<number>();
    let freezes = 0;
    let stutterSeeks = 0;
    for (let seed = 0; seed < 20; seed++) {
      const { log } = simulate(seed, 'peak', 120);
      for (const e of log) {
        if (e.mode === 'stutter') {
          expect(STUTTER_DIVISIONS).toContain(e.division);
          divisions.add(e.division);
          if (Number.isFinite(e.seek)) stutterSeeks += 1;
        }
        if (e.mode === 'freeze') freezes += 1;
      }
    }
    expect(divisions.size).toBeGreaterThanOrEqual(2);
    expect(freezes).toBeGreaterThan(0);
    expect(stutterSeeks).toBeGreaterThan(5);
    // Freeze: pause-Flag gesetzt
    const rep = new ClipRepeat(0);
    const out = createClipAction();
    let paused = false;
    for (let i = 0; i < 60 * 600 && !paused; i++) {
      const t = i / 60;
      rep.step(feat(t), t, 'peak', `s${Math.floor(t / 20)}`, 1, out);
      if (out.mode === 'freeze') { expect(out.pause).toBe(true); paused = true; }
    }
    expect(paused).toBe(true);
  });

  it('does nothing without a beat phase (no unquantized jumps)', () => {
    const rep = new ClipRepeat(1);
    const out = createClipAction();
    for (let i = 0; i < 60 * 120; i++) {
      const t = i / 60;
      rep.step({ ...feat(t), beatPhase: undefined, barPhase: undefined }, t, 'peak', 's', 3, out);
      expect(out.mode).toBe('play');
      expect(Number.isNaN(out.seekTo)).toBe(true);
    }
  });
});

describe('V8.5 Farbpalette', () => {
  it('maps key names and Camelot to the same wheel as the mixer analysis', () => {
    expect(parseKey('8A')).toEqual({ num: 8, minor: true });
    expect(parseKey('Am')).toEqual({ num: 8, minor: true });
    expect(parseKey('C')).toEqual({ num: 8, minor: false });
    expect(parseKey('x')).toBeNull();
    expect(parseKey('13A')).toBeNull();
    const roots = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    for (const r of roots) for (const minor of [false, true]) {
      const key = r + (minor ? 'm' : '');
      const cam = camelotFromAnalysis({ key })!;
      expect(parseKey(key)).toEqual({ num: Number(cam.slice(0, -1)), minor: cam.endsWith('A') });
    }
  });

  it('neighbouring keys are neighbouring hues, the wheel closes', () => {
    expect(keyHue({ num: 9, minor: true }) - keyHue({ num: 8, minor: true })).toBe(30);
    expect(keyHue({ num: 1, minor: false })).toBe(0);
    expect(keyHue({ num: 12, minor: false })).toBe(330);
  });

  it('derives deterministic, seeded palettes; minor darker than major; colours valid', () => {
    const a = derivePalette({ seed: 4, key: '8A' })!;
    expect(derivePalette({ seed: 4, key: '8A' })).toEqual(a);
    expect(a.source).toBe('key');
    expect(a.colors).toHaveLength(4);
    for (const c of a.colors) for (const v of c) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
    const schemes = new Set(Array.from({ length: 12 }, (_, s) => JSON.stringify(derivePalette({ seed: s, key: '8A' })!.colors)));
    expect(schemes.size).toBeGreaterThan(1);
    const lum = (c: readonly number[]) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    expect(lum(derivePalette({ seed: 4, key: '5A' })!.colors[0])).toBeLessThan(lum(derivePalette({ seed: 4, key: '5B' })!.colors[0]) + 1e-9);
  });

  it('uses the average colour of a cover when no key is known; grey/black give nothing', () => {
    const px = new Uint8ClampedArray(4 * 64);
    for (let i = 0; i < 64; i++) px.set([220, 40, 40, 255], i * 4);
    const avg = averageRgb(px, 1)!;
    expect(avg[0]).toBeCloseTo(220 / 255, 3);
    const p = derivePalette({ seed: 1, cover: avg })!;
    expect(p.source).toBe('cover');
    expect(Math.min(p.hueBase, 360 - p.hueBase)).toBeLessThan(5);
    expect(derivePalette({ seed: 1 })).toBeNull();
    expect(derivePalette({ seed: 1, cover: [0.5, 0.5, 0.5] })).toBeNull();
    expect(averageRgb(new Uint8ClampedArray(16), 1)).toBeNull();
  });

  it('applyPalette leaves the original preset untouched and keeps it without a palette', () => {
    const preset = VISUAL_PRESETS[0];
    const before = JSON.stringify(preset);
    const pal = derivePalette({ seed: 2, key: '3B' })!;
    const next = applyPalette(preset, pal);
    expect(JSON.stringify(preset)).toBe(before);
    expect(next.palette.hueBase).toBe(pal.hueBase);
    expect(next.motion).toBe(preset.motion);
    expect(applyPalette(preset, null)).toBe(preset);
  });
});

describe('V8.6 Text-/Logo-Ebene', () => {
  const drive = (c: TextLayerController, from: number, to: number, hook?: (t: number) => void) => {
    const ops: number[] = [];
    for (let t = from; t <= to; t += 1 / 30) {
      hook?.(t);
      ops.push(c.step(t).opacity);
    }
    return ops;
  };

  it('shows nothing without track data', () => {
    const c = new TextLayerController(1);
    c.setTrack(null, 0);
    c.onSection(5);
    expect(Math.max(...drive(c, 0, 60))).toBe(0);
  });

  it('fades the title in after track start and out again, without strobing', () => {
    const c = new TextLayerController(2);
    c.setTrack({ artist: 'A', title: 'T' }, 0);
    const ops = drive(c, 0, 40);
    expect(Math.max(...ops)).toBeGreaterThan(0.8);
    expect(Math.max(...ops)).toBeLessThanOrEqual(MAX_OPACITY + 1e-9);
    expect(ops[0]).toBe(0);
    expect(ops[ops.length - 1]).toBe(0);
    let maxSlope = 0;
    let reversals = 0;
    let lastSign = 0;
    for (let i = 1; i < ops.length; i++) {
      const d = ops[i] - ops[i - 1];
      maxSlope = Math.max(maxSlope, Math.abs(d) * 30);
      const sign = Math.sign(d);
      if (sign !== 0 && lastSign !== 0 && sign !== lastSign) reversals += 1;
      if (sign !== 0) lastSign = sign;
    }
    expect(maxSlope).toBeLessThanOrEqual(MAX_SLEW_PER_S * 1.6);   // weiche Kurve: höchstens 1,5 × Begrenzung
    expect(reversals).toBe(1);                                    // genau ein Auf- und ein Abblenden
  });

  it('shows again only on section changes, with a minimum gap, and never rapidly', () => {
    const c = new TextLayerController(3);
    c.setTrack({ artist: 'Artist', title: 'Title', hasLogo: true }, 0);
    const starts: number[] = [];
    let prev = 0;
    const ops = drive(c, 0, 600, (t) => { if (Math.floor(t * 30) % (30 * 7) === 0) c.onSection(t); });
    ops.forEach((o, i) => { if (prev === 0 && o > 0) starts.push(i / 30); prev = o; });
    expect(starts.length).toBeGreaterThanOrEqual(2);
    expect(starts.length).toBeLessThan(600 / MIN_GAP_S);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeGreaterThanOrEqual(MIN_GAP_S);
  });

  it('is deterministic per seed, varies content/corner between seeds, logo only when present', () => {
    const run = (seed: number, hasLogo: boolean) => {
      const c = new TextLayerController(seed);
      c.setTrack({ artist: 'A', title: 'T', hasLogo }, 0);
      let f = c.step(3);
      f = c.step(3.5);
      return { content: f.content, anchor: f.anchor };
    };
    expect(run(5, true)).toEqual(run(5, true));
    const seen = new Set(Array.from({ length: 30 }, (_, s) => JSON.stringify(run(s, true))));
    expect(seen.size).toBeGreaterThan(4);
    for (let s = 0; s < 30; s++) expect(['title', 'artistTitle']).toContain(run(s, false).content);
  });

  it('sanitises text and lays out inside the canvas', () => {
    expect(sanitizeText(' A\u0000\n B  ')).toBe('A B');
    expect(sanitizeText('x'.repeat(200)).length).toBe(80);
    expect(sanitizeText(5)).toBe('');
    for (const anchor of [0, 1, 2, 3, 4] as const) {
      const box = layoutText({ opacity: 1, content: 'logoTitle', anchor, artist: 'A', title: 'Titel', hasLogo: true, revision: 1 }, 1920, 1080);
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x).toBeLessThanOrEqual(1920);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeLessThan(1080);
      expect(box.logoBox).not.toBeNull();
    }
  });
});

describe('V8 automatischer Regisseur (Zusammenspiel)', () => {
  const scene = (over = {}) => ({ index: 0, kind: 'clip' as const, fade: 1, elapsedS: 10, fadeS: 0.8, clipPosS: 1, ...over });

  it('is deterministic for a seed, applies the track palette to the preset and keeps all 25 effects selectable', () => {
    const run = (seed: number) => {
      const ap = new VisualAutopilot(seed);
      ap.setTrack({ artist: 'A', title: 'T', key: '8A' }, 0);
      const picks: unknown[] = [];
      for (let i = 0; i < 600; i++) {
        const t = i / 60;
        const f = feat(t, { bass: 0.5 + 0.4 * Math.sin(t) });
        ap.step(f, t, scene({ clipPosS: t }), null);
        picks.push(ap.modulate(EFFECT_IDS.slice(0, 5).map((id) => ({ id, amount: 0.6 })), f).map((p) => p.amount));
      }
      return { picks, hue: ap.frame.preset.palette.hueBase, key: ap.directorKey };
    };
    expect(run(2)).toEqual(run(2));
    expect(run(2).picks).not.toEqual(run(3).picks);
    expect(run(2).hue).toBe(keyHue({ num: 8, minor: true }));
    expect(EFFECT_IDS).toHaveLength(25);
  });

  it('modulated amounts stay within 0.1..1 and picks keep their ids', () => {
    const ap = new VisualAutopilot(8);
    for (let i = 0; i < 300; i++) {
      const t = i / 60;
      const f = feat(t, { onset: i % 20 === 0 ? 1 : 0 });
      ap.step(f, t, scene({ kind: 'image' }), null);
      const picks = ap.modulate([{ id: 'bloom', amount: 1 }, { id: 'glitch', amount: 0.25 }], f);
      expect(picks.map((p) => p.id)).toEqual(['bloom', 'glitch']);
      for (const p of picks) { expect(p.amount).toBeGreaterThanOrEqual(0.1); expect(p.amount).toBeLessThanOrEqual(1); }
    }
  });

  it('a detected phase change selects the matching phase macro and can trigger the title', () => {
    const ap = new VisualAutopilot(21);
    ap.setTrack({ artist: 'Artist', title: 'Title' }, 0);
    let changed = 0;
    for (let i = 0; i < 60 * 70; i++) {
      const t = i / 60;
      const f = t < 20 ? feat(t) : t < 35 ? feat(t, { bass: 0.04, energy: 0.15, rms: 0.15 }) : feat(t, { bass: 0.95, energy: 0.95, rms: 0.9 });
      ap.step(f, t, scene({ kind: 'image' }), null);
      if (ap.frame.phaseChanged) changed += 1;
    }
    expect(changed).toBeGreaterThanOrEqual(2);
    expect(ap.currentPhase.id).toBe('peak');
    expect(ap.currentPhase.maxEffects).toBe(4);
  });

  it('pod bundle is current (scene.js contains the autopilot)', () => {
    const bundle = readFileSync('services/audiomonastry-ai-runtime/visual/scene.js', 'utf8');
    expect(bundle).toContain('VisualAutopilot');
    expect(bundle).toContain('u_topOp');
  });
});

describe('V8 Folgeauftrag: Trackdaten, Preset-Modulation, Server-Brücke', () => {
  it('nowPlaying store: dedupes, notifies, unsubscribes; key stays Camelot from the analysis', async () => {
    const np = await import('../src/core/visual/nowPlaying');
    const seen: Array<unknown> = [];
    const off = np.subscribeNowPlaying((v) => seen.push(v));
    np.setNowPlaying({ artist: 'A', title: 'T', key: '8A' });
    np.setNowPlaying({ artist: 'A', title: 'T', key: '8A' });
    np.setNowPlaying({ artist: 'A', title: 'T2', key: '9A' });
    off();
    np.setNowPlaying(null);
    expect(seen).toEqual([{ artist: 'A', title: 'T', key: '8A' }, { artist: 'A', title: 'T2', key: '9A' }]);
    expect(np.getNowPlaying()).toBeNull();
  });

  it('track change re-colours the preset and (re)starts the title; palette changes with the key', () => {
    const ap = new VisualAutopilot(5);
    const base = VISUAL_PRESETS[0];
    expect(ap.withPalette(base)).toBe(base);
    ap.setTrack({ artist: 'A', title: 'T', key: '3B' }, 0);
    const a = ap.withPalette(base);
    expect(a.palette.hueBase).toBe(keyHue({ num: 3, minor: false }));
    ap.setTrack({ artist: 'B', title: 'U', key: '9A' }, 10);
    expect(ap.withPalette(base).palette.hueBase).toBe(keyHue({ num: 9, minor: true }));
    let max = 0;
    for (let i = 0; i < 60 * 12; i++) {
      const t = 10 + i / 60;
      ap.step(feat(t), t, { index: -1, kind: undefined, fade: 1, elapsedS: 0, fadeS: 0.8, clipPosS: 0 }, null);
      max = Math.max(max, ap.frame.text.opacity);
    }
    expect(max).toBeGreaterThan(0.8);
    expect(ap.frame.text.title).toBe('U');
  });

  it('modulates preset parameters deterministically and within limits (field without media)', () => {
    const run = (seed: number) => {
      const ap = new VisualAutopilot(seed);
      const out: number[] = [];
      for (let i = 0; i < 300; i++) {
        const t = i / 60;
        const f = feat(t, { bass: i % 40 < 8 ? 1 : 0.1 });
        ap.step(f, t, { index: -1, kind: undefined, fade: 1, elapsedS: 0, fadeS: 0.8, clipPosS: 0 }, null);
        const p = ap.modulateParams({ zoom: 1, rotation: 0, warp: 0.5, hue: 350, flow: 1, brightness: 0.5, contrast: 0.5, displacement: 0.5, glow: 0.5, symmetry: 2 }, f);
        for (const v of [p.warp, p.glow, p.displacement]) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(1); }
        expect(p.hue).toBeGreaterThanOrEqual(0);
        expect(p.hue).toBeLessThan(360);
        expect(p.symmetry).toBe(2);
        out.push(p.warp + p.glow + p.hue);
      }
      return out;
    };
    expect(run(4)).toEqual(run(4));
    expect(run(4)).not.toEqual(run(5));
    expect(new Set(run(4).map((v) => v.toFixed(3))).size).toBeGreaterThan(20);
  });

  it('shared overlay pass and scene shader carry blend modes (browser and pod use the same renderer code)', () => {
    const gl = readFileSync('src/core/visual/webglRenderer.ts', 'utf8');
    for (const f of ['u_sceneTop', 'u_sceneBlend', 'abs(b - a)', 'overlayPass']) expect(gl).toContain(f);
    expect(readFileSync('src/core/visual/mediaFx.ts', 'utf8')).toContain('createOverlayPass');
  });

  it('server route sanitises track data (text only, https/data logo, empty = none)', async () => {
    const { sanitizeVisTrack } = await import('../server/routes/visPodRoutes');
    expect(sanitizeVisTrack({ artist: ' A\u0000B ', title: 'T'.repeat(300), key: '8A', logoSrc: 'https://x.test/l.png', evil: 1 }))
      .toEqual({ artist: 'A B', title: 'T'.repeat(120), key: '8A', logoSrc: 'https://x.test/l.png' });
    expect(sanitizeVisTrack({ logoSrc: 'http://x.test/l.png', artist: '  ' })).toBeNull();
    expect(sanitizeVisTrack(null)).toBeNull();
    expect(sanitizeVisTrack({ artist: 5 })).toBeNull();
  });
});
