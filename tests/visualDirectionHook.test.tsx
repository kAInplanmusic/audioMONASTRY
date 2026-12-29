// @vitest-environment jsdom
/** Verdrahtung der Regie: Halterrecht, Handvorrang, Modellantworten (gut, langsam, kaputt) und Wirkung in der Show. */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVisualDirection } from '../src/hooks/useVisualDirection';
import { useVisualShow } from '../src/hooks/useVisualShow';
import { VisDirection } from '../src/core/visual/visDirection';
import { IDLE_AUDIO_FEATURES, type AudioFeatures } from '../src/core/visual/types';
import { setPluginSettingsHolderCheck } from '../src/utils/pluginSettings';
import { resetStorageForTests, storageSetJson } from '../src/utils/storage';
import { VISUALS_SWITCH_KEY } from '../src/core/visual/visualsSwitch';
import type { VisualLook } from '../src/core/visual/visAgent';

const music: AudioFeatures = { ...IDLE_AUDIO_FEATURES, energy: 0.6, bass: 0.5, rms: 0.5, bpm: 120 };
let holder = true;
let reply: () => Promise<Response>;

beforeEach(() => {
  holder = true;
  resetStorageForTests();
  storageSetJson(VISUALS_SWITCH_KEY, true);
  setPluginSettingsHolderCheck((id) => id === 'mixer' && holder);
  reply = async () => new Response(JSON.stringify({ ok: false, reason: 'MODEL_NOT_RUNNING' }));
  vi.stubGlobal('fetch', vi.fn(() => reply()));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function setup() {
  const looks: Array<VisualLook | null> = [];
  const hook = renderHook(() => useVisualDirection([], 'fractal', (l) => looks.push(l)));
  let t = performance.now();
  /** Spielt `s` Sekunden Musik im 10-Hz-Raster. */
  const run = (s: number, phase = 'build') => { let last = null as ReturnType<typeof hook.result.current.step>; act(() => { for (let i = 0; i < s * 10; i += 1) { t += 100; last = hook.result.current.step(t, music, phase, false); } }); return last; };
  // Eingriffe nehmen die Seitenuhr: sie muss zur gespielten Zeit passen.
  vi.spyOn(performance, 'now').mockImplementation(() => t);
  const send = async (text: string) => { await act(async () => { hook.result.current.request(text); await Promise.resolve(); }); await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  return { hook, looks, run, send };
}

describe('useVisualDirection', () => {
  it('ohne Mischpult keine Regie; Übernahme schaltet sie ab und gibt Vorschau und Pod frei', () => {
    holder = false;
    const s = setup();
    expect(s.run(2)).toBeNull();
    holder = true;
    s.run(1);
    expect(s.run(6)).not.toBeNull();
    expect(s.looks.at(-1)?.presetId).toBeTruthy();
    holder = false;
    s.run(1);
    expect(s.run(1)).toBeNull();
    expect(s.looks.at(-1)).toBeNull();
    expect(s.hook.result.current.override({ presetId: 'noir' })).toBe(false);
  });

  it('gute Modellantwort auf einen Textwunsch wird übernommen, Handeingriff bleibt', async () => {
    const s = setup();
    s.run(8);
    reply = async () => new Response(JSON.stringify({ ok: true, source: 'small', decision: { look: { presetId: 'inferno', mood: 'duester', effects: [{ id: 'glitch', amount: 1 }, { id: 'edge', amount: 0.5 }] }, note: 'Neunziger-Hardcore' } }));
    await s.send('wie in den Neunzigern');
    expect(s.hook.result.current.note).toContain('Neunziger-Hardcore');
    s.run(6);
    expect(s.looks.at(-1)).toMatchObject({ presetId: 'inferno', mood: 'duester', effects: [{ id: 'edge', amount: 0.5 }] });
    act(() => { s.hook.result.current.override({ presetId: 'noir' }); });
    s.run(50, 'peak');
    expect(s.looks.at(-1)?.presetId).toBe('noir');
  });

  it.each([
    ['kaputt', async () => new Response('<html>502</html>', { status: 200 })],
    ['Fehler', async () => { throw new Error('net'); }],
    ['erfunden', async () => new Response(JSON.stringify({ ok: true, decision: { look: { presetId: 'supernova', effects: [{ id: 'laser' }] }, note: 'x' } }))],
  ] as Array<[string, () => Promise<Response>]>)('Modellantwort %s: verworfen, Stichwortregel gilt', async (_n, answer) => {
    const s = setup();
    s.run(8);
    reply = answer;
    await s.send('ohne Effekte');
    s.run(6);
    expect(s.looks.at(-1)?.effects).toBe('off');
    await s.send('spiel mir ein Lied');
    expect(s.hook.result.current.note).toContain('Nicht verstanden');
  });

  it('langsames Modell: die Regie läuft weiter, die späte Antwort auf einen überholten Wunsch zählt nicht', async () => {
    const s = setup();
    s.run(8);
    let late: (r: Response) => void = () => {};
    reply = () => new Promise((r) => { late = r; });
    await s.send('ruhiger');
    s.run(6);
    expect(s.looks.at(-1)?.energy).toBe('ruhig');
    reply = async () => new Response('{"ok":false}');
    await s.send('härter');
    await act(async () => { late(new Response(JSON.stringify({ ok: true, decision: { look: { energy: 'ruhig', presetId: 'gradient' }, note: '' } }))); await new Promise((r) => setTimeout(r, 0)); });
    s.run(8);
    expect(s.looks.at(-1)?.energy).toBe('hart');
  });

  it('Visuals-Schalter der Session aus: die Regie steht, auch bei offenem Fenster', () => {
    const s = setup();
    expect(s.run(2)).not.toBeNull();
    storageSetJson(VISUALS_SWITCH_KEY, false);
    s.run(1);
    expect(s.run(1)).toBeNull();
    expect(s.looks.at(-1)).toBeNull();
  });

  it('ohne Textwunsch fragt der Client nie ein Modell', () => {
    const s = setup();
    s.run(20, 'build'); s.run(20, 'peak'); s.run(20, 'release');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('Schalter aus: keine Schritte, kein Look; die Wahl liegt in der Session', () => {
    const s = setup();
    s.run(2);
    act(() => s.hook.result.current.setEnabled(false));
    expect(s.run(2)).toBeNull();
    s.hook.unmount();
    expect(setup().hook.result.current.active).toBe(false);
  });
});

describe('Show unter Regie', () => {
  it('hält die Mindeststandzeit auch bei kurzen Clips, schneidet auf Ansage und lässt die Blende nicht springen', () => {
    const { result } = renderHook(() => useVisualShow());
    act(() => { for (let i = 0; i < 6; i += 1) result.current.addScene({ prompt: `s${i}`, kind: 'clip', src: `/x${i}.mp4`, durationS: 2, mediaDurationS: 2 }); });
    const base = performance.now();
    act(() => result.current.startShow());
    const look = { ...new VisDirection(1).look, minDwellS: 9, fadeS: 2 };
    const at: number[] = [];
    let index = result.current.currentIndex;
    const tick = (s: number, cut = false, l = look) => {
      act(() => result.current.tick(base + s * 1000, { ...IDLE_AUDIO_FEATURES, energy: 0.5 }, { look: l, cut }));
      if (result.current.currentIndex !== index) { index = result.current.currentIndex; at.push(s); }
    };
    for (let s = 0.5; s <= 20; s += 0.5) tick(s);
    expect(at.length).toBeGreaterThanOrEqual(2);
    expect(at[0]).toBeGreaterThanOrEqual(9);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(9);
    const cuts = at.length;
    tick(20.5, true); // zu früh nach dem letzten Wechsel ...
    tick(24, true);
    expect(at.length).toBeGreaterThan(cuts);
    vi.spyOn(performance, 'now').mockReturnValue(base + 25_000);
    const running = result.current.frame().fade;
    tick(25, false, { ...look, fadeS: 0.3 });
    expect(result.current.frame().fade).toBeCloseTo(running, 5);
  });
});
