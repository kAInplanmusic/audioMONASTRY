// @vitest-environment jsdom
/**
 * Pult-Oberfläche: Titel und CUE folgen jedem Wechsel der Belegung (Prüfung 2026-12-22),
 * auch wenn er nicht aus der Eingangswahl kommt (Undo, Quelle eingeschaltet, Übernahme).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';

const T = [{ id: 'a', name: 'Titel A', artist: 'X', url: 'a.mp3' }, { id: 'b', name: 'Titel B', artist: 'X', url: 'b.mp3' }];
const h = vi.hoisted(() => ({
  modes: {} as Record<string, string>, stored: null as unknown, live: null as null | ((d: unknown) => void),
  autoload: null as unknown, pfl: new Set<string>(), analysis: {} as Record<string, (a: unknown) => void>,
  rtc: { isMainOutOwner: true, userId: 'me', mainOutOwnerId: 'me', addMainOutUpdateListener: () => () => {}, sendMainOutUpdate: () => {},
    getHandoff: () => h.handoff, subscribeHandoff: () => () => {}, publishDeskNow: vi.fn(), requestHandoff: vi.fn(async () => h.answer) },
  handoff: { entries: [], desk: null } as { entries: unknown[]; desk: unknown }, answer: { ok: true } as Record<string, unknown>,
  runDrop: vi.fn(async () => {}), previewDrop: vi.fn(async () => {}), none: [] as unknown[],
  resume: null as unknown as ReturnType<typeof vi.fn>, engine: null as unknown as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock('../src/utils/audioEngine', () => {
  const deck = new Proxy({}, { get: (_t, k) => (k === 'getState' ? () => ({ playing: false, rate: 1, currentLoop: null, hotCues: [], duration: 0 }) : k === 'getPosition' ? () => 0 : k === 'getSlipPosition' ? () => null : () => false) });
  h.resume = vi.fn();
  const own: Record<string, ReturnType<typeof vi.fn>> = {
    loadTitle: vi.fn(async () => true), decodedTitle: vi.fn(() => null), carryTitle: vi.fn(() => h.resume), setDeskRouting: vi.fn(),
    getPflTracks: vi.fn(() => [...h.pfl]), setChannelPfl: vi.fn((t: string, on: boolean) => { if (on) h.pfl.add(t); else h.pfl.delete(t); }),
    getDeckPlayer: vi.fn(() => deck), getBpm: vi.fn(() => 120), getIsPlaying: vi.fn(() => false), getBeatGrid: vi.fn(() => null),
    readMeterValues: vi.fn(() => null), getPreviewTrack: vi.fn(() => null), getTransportSeconds: vi.fn(() => 0), getTransportTempoNow: vi.fn(() => null),
    deskTitleState: vi.fn(() => ({ playing: false, position: 0, rate: 1 })),
  };
  h.engine = own;
  return { audioEngine: new Proxy(own, { get: (t, k: string) => (t[k] ??= vi.fn()) }) };
});
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: h.rtc }));
vi.mock('../src/utils/audioAnalyzer', () => ({ analyzeMusic: (url: string) => new Promise((r) => { h.analysis[url] = r; }), readStoredAnalysis: () => null }));
vi.mock('../src/utils/dropPlayer', () => ({ runDrop: h.runDrop, previewDrop: h.previewDrop, playPad: vi.fn(async () => true), forgetPad: () => {}, cancelDrop: () => {}, runningDrops: () => h.none, subscribeRunningDrops: () => () => {} }));
vi.mock('../src/utils/pluginSettings', async () => ({
  ...(await import('../src/core/session/pluginSettingsSync')), readPluginSettings: () => h.stored, writePluginSettings: (_id: string, v: unknown) => { h.stored = v; }, flushPluginSettings: () => {},
}));
vi.mock('../src/hooks/useLivePluginSettings', () => ({ useLivePluginSettings: (_id: string, fn: (d: unknown) => void) => { h.live = fn; } }));
vi.mock('../src/context/PluginManagerContext', () => ({ usePluginManager: () => ({ pluginLocks: {} }) }));
vi.mock('../src/context/ModuleStateContext', () => ({ useModuleState: () => ({ moduleStates: h.modes }) }));
vi.mock('../src/data/musicCatalog', () => ({ useMusicCatalog: () => T }));
vi.mock('../src/core/session/sessionPeople', () => ({ personColor: () => '#fff', personLabel: () => '', useSessionPeople: () => [] }));
vi.mock('../src/core/session/pluginTransport', () => ({ readPluginTransport: () => ({ playing: true, at: 0 }), HANDOFF_ONLY: new Set(['drop', 'voice', 'song']) }));
vi.mock('../src/core/session/autoloadSong', () => ({ loadAutoloadSong: () => h.autoload, saveAutoloadSong: () => {}, clearAutoloadSong: () => {} }));
vi.mock('../src/core/audio/mainLevel', () => ({ useMainLevel: () => ({ level: 0, peak: 0 }), readMainLevel: () => ({ level: 0, peak: 0 }) }));

const { MixerDesk } = await import('../src/components/mixer/MixerDesk');
const { loadTitleOnDesk } = await import('../src/core/mixer/deskLoad');
type Desk = { channels: { input: string; cue: boolean }[] };
const desk = () => (h.stored as { desk: Desk }).desk;
const input = (n: number) => (screen.getByLabelText(`Eingang Kanal ${n}`) as HTMLSelectElement).value;
const live = (change: (d: Desk) => void) => act(() => { const d = JSON.parse(JSON.stringify(desk())) as Desk; change(d); h.live?.(d); });

beforeEach(() => { vi.useFakeTimers(); h.modes = {}; h.stored = null; h.autoload = null; h.pfl.clear(); h.rtc.isMainOutOwner = true; h.handoff = { entries: [], desk: null }; h.answer = { ok: true }; vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('MixerDesk: Titel folgen der Belegung', () => {
  it('schaltet jemand die Quelle ein, deren Bus ein Titel nutzt, läuft er auf dem neuen Bus weiter', async () => {
    const ui = render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    expect(desk().channels[0].input).toBe('title:1');
    h.modes = { drop: 'PRO' };
    // MixerDesk ist React.memo: ein neuer Schlüssel an der Umgebung löst den Moduswechsel aus.
    await act(async () => { ui.rerender(<MixerDesk {...({ tick: 1 } as object)} />); });
    expect(desk().channels[0].input).toBe('title:2');
    expect(h.engine.carryTitle).toHaveBeenCalledWith('channel1');
    expect(h.engine.loadTitle).toHaveBeenLastCalledWith('channel2', 'a.mp3');
    expect(h.resume).toHaveBeenCalledWith('channel2');
  });

  it('Undo legt den Titel wieder bereit statt eines stummen Kanals', async () => {
    render(<MixerDesk />);
    act(() => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    const before = JSON.parse(JSON.stringify(desk())) as Desk;
    act(() => { fireEvent.change(screen.getByLabelText('Eingang Kanal 1'), { target: { value: 'song' } }); });
    expect(input(1)).toBe('song');
    h.engine.loadTitle.mockClear();
    await act(async () => { h.live?.(before); });
    expect(input(1)).toBe('title');
    expect(h.engine.loadTitle).toHaveBeenCalledWith('channel1', 'a.mp3');
    expect((screen.getByLabelText('Titel Kanal 1') as HTMLSelectElement).value).toBe('a.mp3');
  });

  it('CUE hört vor, was die Taste zeigt – auch nach Undo und Umzug', () => {
    render(<MixerDesk />);
    act(() => { fireEvent.change(screen.getByLabelText('Eingang Kanal 1'), { target: { value: 'song' } }); });
    live((d) => { d.channels[0].cue = true; });
    expect([...h.pfl]).toEqual(['channel2']);
    act(() => { fireEvent.change(screen.getByLabelText('Eingang Kanal 3'), { target: { value: 'song' } }); });
    expect([...h.pfl]).toEqual([]);
    live((d) => { d.channels[2].input = ''; d.channels[0].input = 'song'; d.channels[0].cue = true; });
    expect([...h.pfl]).toEqual(['channel2']);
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

describe('MixerDesk: Ziehen auf die Kanäle', () => {
  const drop = (item: unknown, target: unknown) => act(async () => { window.dispatchEvent(new CustomEvent('am:desk-drop', { detail: { item, target } })); });

  it('Titel und Plugin-Ausgang landen genau auf dem Zielkanal', async () => {
    render(<MixerDesk />);
    await drop({ kind: 'title', track: T[0] }, { channel: 3 });
    expect(input(4)).toBe('title');
    expect(h.engine.loadTitle).toHaveBeenLastCalledWith(expect.any(String), 'a.mp3');
    await drop({ kind: 'source', id: 'drumsampler' }, { channel: 1 });
    expect(input(2)).toBe('drumsampler');
    await drop({ kind: 'source', id: 'drumsampler' }, { channel: 0 });
    expect(input(1)).toBe('drumsampler');
    expect(input(2)).toBe('');
  });

  it('ohne Mixer passiert nichts außer einem Hinweis; ein Ladefehler wird gemeldet', async () => {
    const notes: string[] = [];
    const on = (e: Event) => { notes.push((e as CustomEvent<string>).detail); };
    window.addEventListener('am:deck-notice', on);
    render(<MixerDesk />);
    h.engine.loadTitle.mockRejectedValueOnce(new Error('x'));
    await drop({ kind: 'title', track: T[0] }, { channel: 0 });
    expect(notes.at(-1)).toContain('läuft nicht');
    h.engine.loadTitle.mockClear(); h.rtc.isMainOutOwner = false;
    act(() => { vi.advanceTimersByTime(700); });
    await drop({ kind: 'title', track: T[0] }, { channel: 0 });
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
    expect(h.engine.loadTitle).toHaveBeenCalledWith('channel1', 'a.mp3');
  });

  it('wirft bei der Übernahme keine laufende Quelle von Kanal 1', () => {
    h.autoload = T[0]; h.rtc.isMainOutOwner = false; h.modes = { drumsampler: 'PRO' };
    render(<MixerDesk />);
    live((d) => { d.channels[0].input = 'drumsampler'; });
    h.rtc.isMainOutOwner = true;
    act(() => { vi.advanceTimersByTime(700); });
    expect(input(1)).toBe('drumsampler');
    expect(h.engine.loadTitle).not.toHaveBeenCalled();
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
    expect(h.runDrop).toHaveBeenCalledWith('e1', split, expect.objectContaining({ track: 'channel1' }));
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

  it('Pad: dropMONK bekommt einen freien Kanal, belegte bleiben', async () => {
    offer({ plan: { kind: 'pad', seed: 1, bpm: 120, sound: { name: 'P', category: 'fill', curves: [], bars: 1 }, pitch: 0, level: 1, length: 1, loop: false, quantizeBeats: 4 } });
    await act(async () => { loadTitleOnDesk({ track: T[0], channel: 0 }); });
    await press('Annehmen');
    expect(input(1)).toBe('title');
    expect(input(2)).toBe('drop');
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
    expect(h.engine.stopDesk).toHaveBeenCalledWith('channel1');
  });
});
