// @vitest-environment jsdom
/**
 * Pult-Oberfläche: Titel und CUE folgen jedem Wechsel des Stands (Undo, Übernahme des Mixers);
 * Plugins stehen in der Leiste „Plugins“ und nie auf einem Kanal (Betreiber 2026-12-30).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';

const T = [{ id: 'a', name: 'Titel A', artist: 'X', url: 'a.mp3' }, { id: 'b', name: 'Titel B', artist: 'X', url: 'b.mp3' }];
const h = vi.hoisted(() => ({
  modes: {} as Record<string, string>, stored: null as unknown, live: null as null | ((d: unknown) => void),
  autoload: null as unknown, pfl: new Set<string>(), analysis: {} as Record<string, (a: unknown) => void>,
  engineHolder: null as boolean | null, level: { level: 0, peak: 0 }, levelWatch: new Set<() => void>(), deskRenders: 0,
  rtc: { isMainOutOwner: true, userId: 'me', mainOutOwnerId: 'me', delegationProof: () => null, addMainOutUpdateListener: () => () => {}, sendMainOutUpdate: () => {},
    getHandoff: () => h.handoff, subscribeHandoff: () => () => {}, publishDeskNow: vi.fn(), requestHandoff: vi.fn(async () => h.answer) },
  handoff: { entries: [], desk: null } as { entries: unknown[]; desk: unknown }, answer: { ok: true } as Record<string, unknown>,
  runDrop: vi.fn(async () => {}), titleGrid: vi.fn(async (): Promise<{ bpm: number; first: number } | null> => null), previewDrop: vi.fn(async () => {}), none: [] as unknown[],
  locks: {} as Record<string, unknown>, engine: null as unknown as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock('../src/utils/audioEngine', () => {
  const deck = new Proxy({}, { get: (_t, k) => (k === 'getState' ? () => ({ playing: false, rate: 1, currentLoop: null, hotCues: [], duration: 0 }) : k === 'getPosition' ? () => 0 : k === 'getSlipPosition' ? () => null : () => false) });
  const own: Record<string, ReturnType<typeof vi.fn>> = {
    isMainHolderActive: vi.fn(() => h.engineHolder ?? h.rtc.isMainOutOwner), loadTitle: vi.fn(async () => true), decodedTitle: vi.fn(() => null),
    getPflTracks: vi.fn(() => [...h.pfl]), setChannelPfl: vi.fn((t: string, on: boolean) => { if (on) h.pfl.add(t); else h.pfl.delete(t); }),
    getDeckPlayer: vi.fn(() => deck), getBpm: vi.fn(() => 120), getIsPlaying: vi.fn(() => false), getBeatGrid: vi.fn(() => null),
    readMeterValues: vi.fn(() => null), getTransportSeconds: vi.fn(() => 0), getTransportTempoNow: vi.fn(() => null),
    deskTitleState: vi.fn(() => ({ playing: false, position: 0, rate: 1 })),
  };
  h.engine = own;
  return { audioEngine: new Proxy(own, { get: (t, k: string) => (t[k] ??= vi.fn()) }) };
});
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: h.rtc }));
vi.mock('../src/utils/audioAnalyzer', () => ({ analyzeMusic: (url: string) => new Promise((r) => { h.analysis[url] = r; }), readStoredAnalysis: () => null }));
vi.mock('../src/utils/dropPlayer', () => ({ runDrop: h.runDrop, titleGrid: h.titleGrid, previewDrop: h.previewDrop, playPad: vi.fn(async () => true), forgetPad: () => {}, cancelDrop: () => {}, runningDrops: () => h.none, subscribeRunningDrops: () => () => {} }));
vi.mock('../src/utils/pluginSettings', async () => ({
  ...(await import('../src/core/session/pluginSettingsSync')), readPluginSettings: () => h.stored, writePluginSettings: (_id: string, v: unknown) => { h.stored = v; }, flushPluginSettings: () => {},
}));
vi.mock('../src/hooks/useLivePluginSettings', () => ({ useLivePluginSettings: (_id: string, fn: (d: unknown) => void) => { h.live = fn; } }));
vi.mock('../src/context/PluginManagerContext', () => ({ usePluginManager: () => ({ pluginLocks: h.locks }) }));
vi.mock('../src/context/ModuleStateContext', () => ({ useModuleState: () => { h.deskRenders += 1; return { moduleStates: h.modes }; } }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => T }));
vi.mock('../src/core/session/sessionPeople', () => ({ personColor: () => '#fff', personLabel: () => '', useSessionPeople: () => [] }));
vi.mock('../src/core/session/pluginTransport', () => ({ readPluginTransport: () => ({ playing: true, at: 0 }), HANDOFF_ONLY: new Set(['drop', 'voice', 'song']) }));
vi.mock('../src/core/session/autoloadSong', () => ({ loadAutoloadSong: () => h.autoload, saveAutoloadSong: () => {}, clearAutoloadSong: () => {} }));
vi.mock('../src/core/audio/mainLevel', () => ({
  readMainLevel: () => h.level, onMainLevel: (l: () => void) => { h.levelWatch.add(l); return () => { h.levelWatch.delete(l); }; },
}));

const { MixerDesk } = await import('../src/components/mixer/MixerDesk');
const { requestDeskFade } = await import('../src/core/mixer/deskFade');
const { loadTitleOnDesk } = await import('../src/core/mixer/deskLoad');
type Desk = { channels: { input: string; cue: boolean; title: unknown }[]; plugins: Record<string, { taken: boolean | null; level: number }> };
const desk = () => (h.stored as { desk: Desk }).desk;
const title = (n: number) => (screen.getByLabelText(`Titel Kanal ${n}`) as HTMLSelectElement).value;
const rerender = (ui: ReturnType<typeof render>) => act(async () => { ui.rerender(<MixerDesk {...({ tick: Math.random() } as object)} />); });
const live = (change: (d: Desk) => void) => act(() => { const d = JSON.parse(JSON.stringify(desk())) as Desk; change(d); h.live?.(d); });

beforeEach(() => { vi.useFakeTimers(); h.modes = {}; h.locks = {}; h.stored = null; h.autoload = null; h.pfl.clear(); h.rtc.isMainOutOwner = true; h.engineHolder = null; h.level = { level: 0, peak: 0 }; h.handoff = { entries: [], desk: null }; h.answer = { ok: true }; vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('MixerDesk: Titel folgen der Belegung', () => {
  it('ein neues Pegelbild zeichnet nur die Pegel, nicht das ganze Pult', () => {
    const { container } = render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    const lit = () => [...container.querySelectorAll('.am-bankm')].map((b) => b.querySelectorAll('.am-on').length);
    const strip = () => (container.querySelector('.am-chans .am-vm i') as HTMLElement).style.height;
    expect([lit(), strip()]).toEqual([[0, 0], '0%']);
    const before = h.deskRenders;
    act(() => { h.level = { level: 1, peak: 1 }; h.levelWatch.forEach((l) => l()); });
    expect(lit()[0]).toBeGreaterThan(0);
    expect(lit()[1]).toBe(0); // Bank II ist leer
    expect(parseFloat(strip())).toBeGreaterThan(0);
    expect(h.deskRenders).toBe(before);
  });

  it('Undo legt den Titel wieder bereit, ein leerer Kanal ist wirklich leer', async () => {
    render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    const before = JSON.parse(JSON.stringify(desk())) as Desk;
    fireEvent.focus(screen.getByLabelText('Titel Kanal 1'));
    act(() => { fireEvent.change(screen.getByLabelText('Titel Kanal 1'), { target: { value: '' } }); });
    expect(title(1)).toBe('');
    expect(desk().channels[0].input).toBe('');
    expect(h.engine.clearTitle).toHaveBeenCalledWith('channel9');
    h.engine.loadTitle.mockClear();
    await act(async () => { h.live?.(before); });
    expect(title(1)).toBe('a.mp3');
    expect(h.engine.loadTitle).toHaveBeenCalledWith('channel9', 'a.mp3');
  });

  it('wer den Mixer übernimmt, bekommt die Titel des Pults', () => {
    render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[1], channel: 2 }); });
    cleanup();
    h.engine.loadTitle.mockClear(); h.rtc.isMainOutOwner = false;
    render(<MixerDesk />);
    expect(h.engine.loadTitle).not.toHaveBeenCalled();
    h.rtc.isMainOutOwner = true;
    act(() => { vi.advanceTimersByTime(700); });
    expect(h.engine.loadTitle.mock.calls).toEqual([['channel11', 'b.mp3']]);
    expect(title(3)).toBe('b.mp3');
  });

  it('ein Titel, der sich nicht laden lässt, belegt keinen Kanal', async () => {
    render(<MixerDesk />);
    h.engine.loadTitle.mockRejectedValueOnce(new Error('x'));
    await act(async () => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    expect(desk().channels[0]).toMatchObject({ input: '', title: null });
  });

  it('CUE hört vor, was die Taste zeigt – auch nach Undo; ein freier Kanal nie', () => {
    render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    live((d) => { d.channels[0].cue = true; });
    expect([...h.pfl]).toEqual(['channel9']);
    live((d) => { d.channels[0].input = ''; });
    expect([...h.pfl]).toEqual([]);
    live((d) => { d.channels[4].cue = true; });
    expect([...h.pfl]).toEqual([]);
  });

  it('die späte Analyse des alten Titels gilt nicht für den neuen', async () => {
    render(<MixerDesk />);
    await act(async () => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    await act(async () => { loadTitleOnDesk({ track: T[1], channel: 0 }); });
    await act(async () => { h.analysis['b.mp3']({ bpm: 140, key: 'Am' }); });
    await act(async () => { h.analysis['a.mp3']({ bpm: 99, key: 'C' }); });
    expect(screen.getAllByText(/140 BPM/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/99 BPM/)).toBeNull();
  });
});

describe('MixerDesk: Plugins übernehmen', () => {
  const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;

  it('ein eingeschaltetes Plugin geht erst mit „Übernehmen“ in den Main, ohne einen Kanal zu belegen', async () => {
    h.locks = { syntisampler: { active: true, lockedBy: 'other' } };
    const ui = render(<MixerDesk />);
    expect(button(/^syntisampler.* übernehmen$/i).disabled).toBe(true);
    h.modes = { syntisampler: 'PRO' };
    await rerender(ui);
    expect(desk().plugins.syntisampler.taken).toBeNull();
    act(() => { fireEvent.click(button(/^syntisampler.* übernehmen$/i)); });
    expect(desk().plugins.syntisampler.taken).toBe(true);
    expect(desk().channels.every((c) => c.input === '')).toBe(true);
    act(() => { fireEvent.click(button(/^syntisampler.* aus dem Main nehmen$/i)); });
    expect(desk().plugins.syntisampler.taken).toBe(false);
  });

  it('eigene Plugins des DJ sind gleich im Main; nach dem Ausschalten fragt die nächste Person neu', async () => {
    h.locks = { stem: { active: true, lockedBy: 'me' } }; h.modes = { stem: 'PRO' };
    const ui = render(<MixerDesk />);
    act(() => { vi.advanceTimersByTime(700); });
    expect(desk().plugins.stem.taken).toBe(true);
    h.modes = { stem: 'OFF' };
    await rerender(ui);
    expect(desk().plugins.stem.taken).toBeNull();
  });

  it('ein älterer Stand vom Server nimmt dem DJ sein eigenes Plugin nicht aus dem Main, sein eigenes Nein bleibt', () => {
    h.locks = { stem: { active: true, lockedBy: 'me' } }; h.modes = { stem: 'PRO' };
    render(<MixerDesk />);
    act(() => { vi.advanceTimersByTime(700); });
    live((d) => { d.plugins.stem.taken = null; });
    expect(desk().plugins.stem.taken).toBe(true);
    act(() => { fireEvent.click(button(/^stem.* aus dem Main nehmen$/i)); });
    expect(desk().plugins.stem.taken).toBe(false);
  });

  it('ohne Mixer lässt sich nichts übernehmen', () => {
    h.rtc.isMainOutOwner = false; h.modes = { stem: 'PRO' };
    render(<MixerDesk />);
    expect(button(/^stem.* übernehmen$/i).disabled).toBe(true);
  });
});

describe('MixerDesk: Ziehen auf die Kanäle', () => {
  const drop = (track: unknown, target: unknown) => act(async () => { window.dispatchEvent(new CustomEvent('am:desk-drop', { detail: { track, target } })); });

  it('ein Titel landet genau auf dem Zielkanal', async () => {
    render(<MixerDesk />);
    await drop(T[0], { channel: 3 });
    expect(title(4)).toBe('a.mp3');
    expect(h.engine.loadTitle).toHaveBeenLastCalledWith('channel12', 'a.mp3');
  });

  it('ohne Mixer passiert nichts außer einem Hinweis; ein Ladefehler wird gemeldet', async () => {
    const notes: string[] = [];
    const on = (e: Event) => { notes.push((e as CustomEvent<string>).detail); };
    window.addEventListener('am:deck-notice', on);
    render(<MixerDesk />);
    h.engine.loadTitle.mockRejectedValueOnce(new Error('x'));
    await drop(T[0], { channel: 0 });
    expect(notes.at(-1)).toContain('läuft nicht');
    h.engine.loadTitle.mockClear(); h.rtc.isMainOutOwner = false;
    act(() => { vi.advanceTimersByTime(700); });
    await drop(T[0], { channel: 0 });
    expect(notes.at(-1)).toContain('Nur wer den Mixer hält');
    expect(h.engine.loadTitle).not.toHaveBeenCalled();
    window.removeEventListener('am:deck-notice', on);
  });
});

describe('MixerDesk: Autoload', () => {
  it('lädt auch, wenn der Mixer erst nach dem Katalog übernommen wird', () => {
    h.autoload = T[0]; h.rtc.isMainOutOwner = false;
    render(<MixerDesk />);
    h.rtc.isMainOutOwner = true;
    act(() => { vi.advanceTimersByTime(700); });
    expect(h.engine.loadTitle).toHaveBeenCalledWith('channel9', 'a.mp3');
  });

  it('Übernahme: Titel laden erst, wenn auch die Engine den neuen Halter kennt – dann aber sicher', () => {
    render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[1], channel: 0 }); });
    cleanup();
    h.rtc.isMainOutOwner = false;
    render(<MixerDesk />);
    h.engine.loadTitle.mockClear();
    // Der Server meldet den Wechsel, bevor die App die Engine umstellt: ein Laden würde jetzt verpuffen.
    h.rtc.isMainOutOwner = true; h.engineHolder = false;
    act(() => { vi.advanceTimersByTime(700); });
    act(() => { h.live?.(JSON.parse(JSON.stringify(desk()))); });
    expect(h.engine.loadTitle).not.toHaveBeenCalled();
    h.engineHolder = true;
    act(() => { vi.advanceTimersByTime(700); });
    expect(h.engine.loadTitle).toHaveBeenCalledWith('channel9', 'b.mp3');
  });

  it('wirft bei der Übernahme keinen Titel von Kanal 1', () => {
    render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[1], channel: 0 }); });
    cleanup();
    h.autoload = T[0]; h.rtc.isMainOutOwner = false;
    render(<MixerDesk />);
    h.rtc.isMainOutOwner = true;
    act(() => { vi.advanceTimersByTime(700); });
    expect(title(1)).toBe('b.mp3');
  });

  it('Kanalregler vom Controller landen im Session-Stand, bei Nicht-Haltern nicht', () => {
    render(<MixerDesk />);
    const send = (patch: object) => act(() => { window.dispatchEvent(new CustomEvent('studio-desk-channel', { detail: { index: 2, patch } })); });
    send({ fader: 0.25 }); send({ pan: -0.5 });
    expect(desk().channels[2]).toMatchObject({ fader: 0.25, pan: -0.5 });
    cleanup();
    h.rtc.isMainOutOwner = false;
    render(<MixerDesk />);
    send({ fader: 1 });
    expect(desk().channels[2]).toMatchObject({ fader: 0.25 });
  });
});

describe('MixerDesk: Für den DJ', () => {
  const ref = (channel: number, t: { url: string; name: string }) => ({ channel, url: t.url, name: t.name });
  const offer = (more: object) => {
    const entry = { id: 'e1', origin: 'drop', title: 'Teilung', detail: '4 Takte', by: 'x', at: 0, status: 'open', ...more };
    h.handoff = { entries: [entry], desk: null };
    h.answer = { ok: true, entry: { ...entry, status: 'approved' } };
    render(<MixerDesk />);
  };
  const press = (name: string | RegExp) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
  const split = { kind: 'split', seed: 1, style: 'riser', buildBars: 2, dropBars: 2, target: ref(0, T[0]) };

  it('Annehmen: erst der Server, dann genau dieser Drop in den Titel', async () => {
    offer({ plan: split });
    await act(async () => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    await press('Annehmen');
    expect(h.rtc.requestHandoff.mock.calls).toEqual([['decide', { id: 'e1', accept: true }]]);
    expect(h.runDrop).toHaveBeenCalledWith('e1', split, expect.objectContaining({ track: 'channel9' }));
  });

  it('Der Server lehnt ab (schon entschieden, verfallen): nichts spielt, der Grund steht da', async () => {
    offer({ plan: split });
    h.answer = { ok: false, reason: 'expired' };
    await press('Annehmen');
    expect(h.runDrop).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('verfallen');
  });

  it('Ablehnen und Vorhören spielen nichts im Main', async () => {
    offer({ plan: split });
    await press('▶ Vorhören');
    expect(h.previewDrop).toHaveBeenCalledWith(split, 0);
    await press('Teilung ablehnen');
    expect(h.rtc.requestHandoff.mock.calls).toEqual([['decide', { id: 'e1', accept: false }]]);
    expect(h.runDrop).not.toHaveBeenCalled();
  });

  it('Ohne Mixer gibt es die Liste nicht', () => {
    h.rtc.isMainOutOwner = false;
    offer({ plan: split });
    expect(screen.queryByTestId('for-dj')).toBeNull();
  });

  it('Pad: das Ja des DJ nimmt dropMONK in den Main, kein Kanal wird belegt', async () => {
    offer({ plan: { kind: 'pad', seed: 1, bpm: 120, sound: { name: 'P', category: 'fill', curves: [], bars: 1 }, pitch: 0, level: 1, length: 1, loop: false, quantizeBeats: 4 } });
    live((d) => { d.plugins.drop.taken = false; });
    await press('Annehmen');
    expect(desk().plugins.drop.taken).toBe(true);
    expect(desk().channels.every((c) => c.input === '')).toBe(true);
    expect(h.runDrop).toHaveBeenCalledTimes(1);
  });

  it('Stimme oder Song: auf den freien Kanal, der Eintrag bleibt abrufbar', async () => {
    offer({ origin: 'voice', title: 'Stimme', audio: { url: '/api/media/uploads/v.wav', name: 'Stimme', seconds: 3 } });
    await press('Auf freien Kanal');
    expect(h.engine.loadTitle).toHaveBeenLastCalledWith(expect.any(String), '/api/media/uploads/v.wav');
    expect(h.rtc.requestHandoff).not.toHaveBeenCalled();
  });

  it('Übergang: gleiche Leistung über die beiden Kanal-Fader, danach stoppt der alte Titel', async () => {
    const plan = { kind: 'crossfade', from: ref(0, T[0]), to: ref(1, T[1]), bars: 4 };
    offer({ plan });
    await act(async () => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    await act(async () => { loadTitleOnDesk({ track: T[1], channel: 1 }); });
    live((d) => { (d.channels[0] as unknown as { fader: number }).fader = 0.8; });
    act(() => { vi.advanceTimersByTime(700); }); // erster UI-Takt nach der Übernahme
    await press('Annehmen');
    const fader = (i: number) => (desk().channels[i] as unknown as { fader: number }).fader;
    // 4 Takte bei 120 BPM = 8 s
    act(() => { vi.advanceTimersByTime(4000); });
    const goal = Math.hypot(fader(0), fader(1));
    expect(fader(0)).toBeCloseTo(0.8 * Math.SQRT1_2, 1);
    expect(goal).toBeGreaterThan(0.7);
    expect(h.engine.triggerDesk).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(4200); });
    expect(fader(0)).toBeCloseTo(0, 5);
    expect(h.engine.stopDesk).toHaveBeenCalledWith('channel9');
  });

  it('Übergang: der neue Titel setzt im Audio-Takt so ein, dass sein erster Schlag auf der Taktgruppe liegt', async () => {
    offer({ plan: { kind: 'crossfade', from: ref(0, T[0]), to: ref(1, T[1]), bars: 4 } });
    await act(async () => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    await act(async () => { loadTitleOnDesk({ track: T[1], channel: 1 }); });
    act(() => { vi.advanceTimersByTime(700); });
    // Titel 1 läuft bei 10,2 s mit 120 BPM (Schläge ab 0), Titel 2 steht am Anfang, sein erster Schlag liegt bei 0,2 s.
    const began = performance.now();
    h.titleGrid.mockImplementation(async (...a: unknown[]) => ({ bpm: 120, first: a[0] === T[0].url ? 0 : 0.2 }));
    h.engine.deskTitleState.mockImplementation(((track: string) => (track === 'channel9'
      ? { playing: true, position: 10.2 + (performance.now() - began) / 1000, rate: 1 } : { playing: false, position: 0, rate: 1 })) as never);
    await press('Annehmen');
    act(() => { vi.advanceTimersByTime(2000); });
    // Nächste Taktgruppe mit 0,5 s Vorlauf: 12,0 s; Einsatz 0,2 s davor.
    expect(h.engine.triggerDesk.mock.calls).toEqual([['channel10', 0.9, { track: 'channel9', position: expect.closeTo(11.8, 6) }]]);
  });

  it('Einblenden bewegt den echten Fader; der eigene Griff des DJ beendet es', () => {
    render(<MixerDesk />);
    live((d) => { (d as unknown as { master: number }).master = 0.2; (d.channels[2] as unknown as { fader: number }).fader = 0; });
    const master = () => (desk() as unknown as { master: number }).master, ch3 = () => (desk().channels[2] as unknown as { fader: number }).fader;
    act(() => { vi.advanceTimersByTime(700); }); // erster UI-Takt nach der Übernahme
    act(() => requestDeskFade({ seconds: 4 }));
    act(() => { vi.advanceTimersByTime(2000); });
    expect(master()).toBeCloseTo(0.5, 1);
    act(() => { vi.advanceTimersByTime(2100); });
    expect(master()).toBeCloseTo(0.8, 5);
    expect(() => requestDeskFade({ seconds: 4 })).toThrow('Main steht schon oben.');
    act(() => requestDeskFade({ seconds: 2, channel: 'channel3' }));
    act(() => { vi.advanceTimersByTime(1000); });
    expect(ch3()).toBeCloseTo(0.375, 1);
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Kanalfader 3' }), { key: 'PageDown' });
    const own = ch3();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(ch3()).toBe(own);
    expect(() => requestDeskFade({ channel: 9 })).toThrow('Kanal 1–8');
    h.rtc.isMainOutOwner = false;
    expect(() => requestDeskFade({})).toThrow('Nur wer den Mixer hält');
  });
});
