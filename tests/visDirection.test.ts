import { describe, expect, it } from 'vitest';
import {
  HOLD_MS, MIN_CHANGE_MS, VisDirection, catalogOf, cleanEffectList, parseRequest, steerScene, withDwell,
} from '../src/core/visual/visDirection';
import { VisualAutopilot } from '../src/core/visual/autopilot';
import { EFFECT_IDS } from '../src/core/visual/effects/registry';
import { createShowState, tickShow, type ShowScene } from '../src/core/visual/showOrchestrator';
import { IDLE_AUDIO_FEATURES, type AudioFeatures } from '../src/core/visual/types';
import { VISUAL_PRESETS } from '../src/core/visual/visualPresets';

const BPM = 128;
const BAR_S = 240 / BPM;
const DT = 1 / 30;
/** Nachgestellter Titel: ruhiges Intro, Aufbau, Drop, Breakdown mit Melodie, zweiter Drop. */
function song(t: number): AudioFeatures {
  const part = t < 30 ? [0.12, 0.22, 0.1] : t < 60 ? [0.3, 0.2 + ((t - 30) / 30) * 0.3, 0.2] : t < 110 ? [0.9, 0.9, 0.3]
    : t < 145 ? [0.05, 0.25, 0.9] : [0.95, 0.92, 0.3];
  const beat = ((t * BPM) / 60) % 1;
  return {
    ...IDLE_AUDIO_FEATURES, bpm: BPM, bass: part[0], mid: part[1], treble: part[1], rms: part[1], energy: part[1], melodyStrength: part[2],
    onset: beat < 0.06 ? 0.95 : 0, beatPhase: beat, barPhase: (t / BAR_S) % 1,
  };
}

const scenes: ShowScene[] = (['ruhig', 'mittel', 'hart'] as const).flatMap((energy) => (['cool', 'duester', 'neutral'] as const).flatMap((mood) =>
  [0, 1].map((n) => ({ id: `${energy}-${mood}-${n}`, label: `${energy} ${mood}`, prompt: 'x', kind: 'clip' as const, src: `${energy}${mood}${n}`, durationS: 3, mediaDurationS: 3, mood, energy }))));

interface Event { t: number; look: VisDirection['look']; section: string; source: string }

/** Spielt den Titel mit denselben Bausteinen wie `useVisualShow` durch. */
function play(seed: number, endS: number, onFrame?: (d: VisDirection, t: number) => void) {
  const direction = new VisDirection(seed, { catalog: catalogOf(scenes) });
  const autopilot = new VisualAutopilot(seed);
  const looks: Event[] = [];
  const cuts: Array<{ t: number; scene: ShowScene; look: VisDirection['look'] }> = [];
  let state = createShowState(0, 0, 0, seed);
  let maxStepMs = 0;
  for (let i = 0; i * DT < endS; i += 1) {
    const t = i * DT;
    const f = song(t);
    onFrame?.(direction, t);
    const t0 = performance.now();
    const changed = direction.observe(f, autopilot.currentPhase.id, t * 1000);
    maxStepMs = Math.max(maxStepMs, performance.now() - t0);
    const look = direction.look;
    if (changed) looks.push({ t, look, section: direction.music.section, source: direction.source });
    const opts = { ...autopilot.currentPhase.show, seed, minDwellS: look.minDwellS, fadeS: look.fadeS };
    if (direction.cut && t * 1000 - state.startedAtMs >= 2000) Object.assign(opts, { minDwellS: 0, onsetThreshold: 0, quantize: 'off' });
    const r = tickShow(state, withDwell(scenes, look.minDwellS), f, t * 1000, opts);
    state = r.advanced ? steerScene(scenes, state, r.state, look) : r.state;
    if (r.advanced) cuts.push({ t, scene: scenes[state.index], look });
    autopilot.step(f, t, { index: state.index, kind: 'clip', fade: r.fade, elapsedS: r.elapsedS, fadeS: look.fadeS, clipPosS: 0 }, null);
  }
  return { direction, looks, cuts, maxStepMs };
}
const barDistance = (t: number) => { const x = (t / BAR_S) % 1; return Math.min(x, 1 - x) * BAR_S; };

describe('Regie am nachgestellten Titel', () => {
  const run = play(11, 190);

  it('folgt den Abschnitten: Drop hart und effektreich, Breakdown ruhig mit langen Blenden', () => {
    const drop = run.looks.find((e) => e.section === 'drop')!;
    expect(drop.t).toBeGreaterThan(60);
    expect(drop.t).toBeLessThan(70);
    expect(drop.look).toMatchObject({ energy: 'hart', maxEffects: 3, fadeS: 0.3 });
    expect(drop.look.effects).toHaveLength(3);
    const rest = run.looks.find((e) => e.t > 110 && e.section === 'break')!;
    expect(rest.look.energy).toBe('ruhig');
    expect(rest.look.effects).toHaveLength(1);
    expect(rest.look.fadeS).toBeGreaterThan(1);
    expect(['liquid', 'plasma', 'gradient']).toContain(rest.look.presetId); // klare Melodie
    expect(new Set(run.looks.map((e) => e.look.presetId)).size).toBeGreaterThan(3);
  });

  it('wechselt Look und Szene nur auf der Taktgrenze, mit Abstand', () => {
    for (const e of run.looks.slice(1)) expect(barDistance(e.t)).toBeLessThanOrEqual(DT + 1e-6);
    for (let i = 1; i < run.looks.length; i += 1) expect((run.looks[i].t - run.looks[i - 1].t) * 1000).toBeGreaterThanOrEqual(MIN_CHANGE_MS);
    for (let i = 1; i < run.cuts.length; i += 1) expect(run.cuts[i].t - run.cuts[i - 1].t).toBeGreaterThanOrEqual(2 - DT);
  });

  it('bleibt weit unter drei Bildwechseln je Sekunde und wechselt in 16 Takten höchstens einmal den Look', () => {
    const at = [...run.looks.map((e) => e.t), ...run.cuts.map((c) => c.t)];
    for (const t of at) expect(new Set(at.filter((x) => x >= t && x < t + 1)).size).toBeLessThanOrEqual(2);
    expect(run.looks.length).toBeLessThan(190 / (8 * BAR_S));
  });

  it('zeigt Szenen passend zur Energie des Abschnitts', () => {
    const inDrop = run.cuts.filter((c) => c.t > 68 && c.t < 108);
    expect(inDrop.length).toBeGreaterThan(3);
    expect(inDrop.every((c) => c.scene.energy === 'hart')).toBe(true);
    expect(run.cuts.filter((c) => c.t > 122 && c.t < 144).every((c) => c.scene.energy === 'ruhig')).toBe(true);
  });

  it('ist je Seed reproduzierbar, aber nicht immer gleich', () => {
    const flat = (r: ReturnType<typeof play>) => JSON.stringify(r.looks);
    expect(flat(play(11, 190))).toBe(flat(run));
    expect(flat(play(12, 190))).not.toBe(flat(run));
  });
});

describe('Vorrang des Mixer-Halters', () => {
  it('Handeingriff wirkt sofort und bleibt über Abschnittswechsel stehen, danach übernimmt die Regie wieder', () => {
    let at = -1;
    const run = play(11, 190, (d, t) => { if (at < 0 && t >= 55) { at = t; d.override({ presetId: 'noir' }, t * 1000); } });
    const held = run.looks.filter((e) => e.t > at && (e.t - at) * 1000 < HOLD_MS);
    expect(held.some((e) => e.section === 'drop')).toBe(true); // die Regie arbeitet weiter ...
    expect(held.every((e) => e.look.presetId === 'noir')).toBe(true); // ... rührt das Gesetzte aber nicht an
    expect(run.looks.some((e) => (e.t - at) * 1000 > HOLD_MS && e.look.presetId !== 'noir')).toBe(true);
  });

  it('Modellvorschlag überschreibt weder Handeingriff noch wartenden Textwunsch', () => {
    const d = new VisDirection(1);
    d.observe(song(0), 'build', 0);
    d.override({ presetId: 'noir' }, 5000);
    d.request('mehr Kaleidoskop', 9000);
    d.propose({ look: { presetId: 'psy', effects: 'off', fadeS: 1 }, note: '' }, 9100);
    for (let t = 9; t < 20; t += DT) d.observe(song(t), 'build', t * 1000);
    expect(d.look.presetId).toBe('noir');
    expect(d.look.effects).toEqual(expect.arrayContaining([{ id: 'kaleido', amount: 0.7 }]));
    d.propose({ look: { presetId: 'psy', fadeS: 1.7 }, note: '' }, 20_000);
    for (let t = 20; t < 26; t += DT) d.observe(song(t), 'build', t * 1000);
    expect(d.look).toMatchObject({ presetId: 'noir', fadeS: 1.7 });
    expect(d.source).toBe('model');
  });

  it('Flackereffekte kommen nie ins Bild: weder aus Regeln noch von Modell oder Text', () => {
    const d = new VisDirection(1);
    d.observe(song(0), 'build', 0);
    d.propose({ look: { effects: [{ id: 'glitch', amount: 1 }, { id: 'twitch', amount: 1 }] }, note: '' }, 5000);
    d.request('mehr Glitch', 5000);
    for (let t = 5; t < 12; t += DT) d.observe(song(t), 'build', t * 1000);
    expect((d.look.effects as Array<{ id: string }>).map((e) => e.id)).toContain('voronoi');
    for (let seed = 0; seed < 12; seed += 1) {
      for (const e of play(seed, 120).looks) for (const fx of e.look.effects as Array<{ id: string }>) expect(['glitch', 'twitch']).not.toContain(fx.id);
    }
  });

  it('Stille: kein Wechsel', () => {
    const d = new VisDirection(1);
    let changes = 0;
    for (let t = 0; t < 120; t += DT) changes += d.observe(IDLE_AUDIO_FEATURES, t < 60 ? 'build' : 'trance', t * 1000) ? 1 : 0;
    expect(changes).toBe(0);
  });

  it('ohne Tempo und Taktlage läuft die Regie auf einer Ersatzuhr', () => {
    const d = new VisDirection(1);
    let changes = 0;
    for (let t = 0; t < 120; t += DT) changes += d.observe({ ...IDLE_AUDIO_FEATURES, energy: 0.5, rms: 0.5 }, 'build', t * 1000) ? 1 : 0;
    expect(changes).toBeGreaterThanOrEqual(3);
    expect(changes).toBeLessThanOrEqual(5);
  });
});

describe('Textwunsch ohne Modell', () => {
  const look = new VisDirection(1).look;
  it.each([
    ['bitte ruhiger', { energy: 'ruhig', maxEffects: 1 }],
    ['viel härter!', { energy: 'hart' }],
    ['düstere Bilder', { mood: 'duester' }],
    ['mach was mit Feuer', { presetId: 'inferno' }],
    ['ohne Effekte', { effects: 'off' }],
    ['weiche Übergänge', { fadeS: 3 }],
  ])('%s', (text, expected) => { expect(parseRequest(text, look)?.look).toMatchObject(expected); });

  it('Unbekanntes wird nicht gedeutet; "automatisch" gibt alles frei', () => {
    expect(parseRequest('spiel mir ein Lied', look)).toBeNull();
    const d = new VisDirection(1);
    d.override({ presetId: 'noir' }, 0);
    expect(d.isHeld('presetId', 1)).toBe(true);
    expect(d.request('wieder automatisch', 1)).toContain('automatisch');
    expect(d.isHeld('presetId', 2)).toBe(false);
  });

  it('jeder Wunsch bleibt im erlaubten Rahmen', () => {
    for (const text of ['härter mit Glitch und Pixeln, Kaleidoskop, RGB, Raster', 'mehr Effekte', 'ruhig, Sterne']) {
      const out = parseRequest(text, { ...look, effects: [{ id: 'bloom', amount: 0.5 }] })!.look;
      if (Array.isArray(out.effects)) { expect(out.effects.length).toBeLessThanOrEqual(4); for (const e of out.effects) expect(EFFECT_IDS).toContain(e.id); }
      if (out.presetId) expect(VISUAL_PRESETS.map((p) => p.id)).toContain(out.presetId);
    }
  });
});

describe('Hilfen', () => {
  it('Effektliste: nur bekannte IDs, höchstens sechs, begrenzte Stärke', () => {
    expect(cleanEffectList([{ id: 'bloom', amount: 7 }, { id: 'edge', amount: 0.5 }])).toEqual([{ id: 'bloom', amount: 1 }, { id: 'edge', amount: 0.5 }]);
    for (const bad of [[], 'auto', [{ id: 'nope', amount: 1 }], [{ id: 'bloom' }], [null], Array(7).fill({ id: 'bloom', amount: 1 })]) expect(cleanEffectList(bad)).toBeNull();
  });

  it('steerScene lässt die Wahl der Show stehen, wenn es nichts Passendes gibt', () => {
    const before = createShowState(0, 0, 0, 1);
    const chosen = { ...before, index: 3, transitions: 1, recent: [0, 3] };
    const base = new VisDirection(1).look;
    expect(steerScene(scenes, before, chosen, base)).toBe(chosen);
    expect(steerScene(scenes, before, chosen, { ...base, mood: 'lustig' })).toBe(chosen);
    expect(scenes[steerScene(scenes, before, chosen, { ...base, energy: 'hart', mood: 'cool' }).index]).toMatchObject({ energy: 'hart', mood: 'cool' });
  });

  it('Last: ein Regieschritt kostet weit unter 1 % eines 60-Hz-Bildes', () => {
    const d = new VisDirection(3);
    const n = 60_000;
    const f = song(70);
    const t0 = performance.now();
    for (let i = 0; i < n; i += 1) d.observe(f, 'peak', i * 16.7);
    const perStepMs = (performance.now() - t0) / n;
    console.info(`[regie] ${(perStepMs * 1000).toFixed(2)} µs je Schritt`);
    expect(perStepMs).toBeLessThan(0.167);
  });
});
