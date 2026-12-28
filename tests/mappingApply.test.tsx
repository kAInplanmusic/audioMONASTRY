// @vitest-environment jsdom
/**
 * MIDI-P2-001: Tests für die bisher ungetestete Mapping-Anwendung
 * (`useMappingApply.applyMappedParameter`) und den Learn-Hook (`useMapping`).
 *
 * Der Dispatcher ist die einzige Stelle, die abstrakte Mapping-Targets
 * (`mixer.channel3.volume`) in echte Engine-Aufrufe übersetzt — Fehler dort
 * wirken sich direkt auf den hörbaren Pfad aus, deshalb wird hier jeder
 * unterstützte Zielpfad und die Wert-Klemmung geprüft. Die Audio-Engine wird
 * dafür gemockt (kein AudioContext im Test).
 */
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import type { ControlEvent } from '../src/core/interfaces';

const setChannelGain = vi.fn();
const setChannelPan = vi.fn();
const setMasterVolume = vi.fn();
const setWorkletParam = vi.fn();
const deckStub = {
  play: vi.fn(), cue: vi.fn(), hotCue: vi.fn(), setRate: vi.fn(),
  setLoopIn: vi.fn(), setLoopOut: vi.fn(), toggleLoop: vi.fn(),
  beatJump: vi.fn(), setKeyLock: vi.fn(),
  getState: () => ({ trackBpm: 120 }),
};

vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: {
    readMeterValues: () => null,
    setChannelGain: (track: string, v: number) => setChannelGain(track, v),
    setChannelPan: (track: string, v: number) => setChannelPan(track, v),
    setMasterVolume: (v: number) => setMasterVolume(v),
    setWorkletParam: (param: string, v: number) => setWorkletParam(param, v),
    getDeckPlayer: () => deckStub,
  },
}));

const { applyMappedParameter, connectMidiMappings, SUPPORTED_MAPPING_TARGETS, useControlMappings } = await import('../src/hooks/useMappingApply');
const { DECK_NOTICE_EVENT, DECK_SHORTCUT_EVENT, DENIED_NOTICE, DESK_CHANNEL_EVENT } = await import('../src/core/input/shortcuts');
const { controlHub } = await import('../src/core/hardware/ControlHub');
const { webRTCManager } = await import('../src/utils/WebRTCManager');
const { useMapping } = await import('../src/hooks/useMapping');
const { mappingStore } = await import('../src/core/mapping/MappingStore');
const { setMasterLevelWriter } = await import('../src/core/session/masterLevelSession');
const { setPluginSettingsHolderCheck } = await import('../src/utils/pluginSettings');
const deskMaster = vi.fn();
/** Kanalregler laufen über den Pult-Stand (Main/PA, Anzeige, andere Nutzer), nicht direkt in die Engine. */
const deskChannel = vi.fn();
window.addEventListener(DESK_CHANNEL_EVENT, (e) => deskChannel((e as CustomEvent).detail));
const masterGain = vi.fn();
setMasterLevelWriter({ deskMaster: (v: number) => deskMaster(v), masterGain: (v: number) => masterGain(v) });

const ccEvent = (parameter = 21, value = 100): ControlEvent => ({
  sourceDevice: 'port-1',
  sourceProtocol: 'midi',
  channel: 1,
  parameter,
  value,
  resolution: 127,
  messageType: 'cc',
  timestamp: 0,
});

beforeEach(() => {
  setChannelGain.mockClear();
  setChannelPan.mockClear();
  deskChannel.mockClear();
  setMasterVolume.mockClear();
  setWorkletParam.mockClear();
  deskMaster.mockClear();
  masterGain.mockClear();
  mappingStore.engineRef.clear();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe('Mapping-Anwendung (Dispatcher)', () => {
  it('setzt Kanal-Lautstärke und klemmt Werte auf 0..1', () => {
    expect(applyMappedParameter('mixer.channel3.volume', 0.4)).toBe(true);
    expect(deskChannel).toHaveBeenCalledWith({ index: 2, patch: { fader: 0.4 } });

    applyMappedParameter('mixer.channel1.volume', 5);
    expect(deskChannel).toHaveBeenLastCalledWith({ index: 0, patch: { fader: 1 } });
    applyMappedParameter('mixer.channel1.volume', -3);
    expect(deskChannel).toHaveBeenLastCalledWith({ index: 0, patch: { fader: 0 } });
    expect(setChannelGain).not.toHaveBeenCalled();
  });

  it('rechnet Pan von 0..1 auf -1..1 um', () => {
    applyMappedParameter('mixer.channel2.pan', 0.5);
    expect(deskChannel).toHaveBeenLastCalledWith({ index: 1, patch: { pan: 0 } });
    applyMappedParameter('mixer.channel2.pan', 1);
    expect(deskChannel).toHaveBeenLastCalledWith({ index: 1, patch: { pan: 1 } });
    applyMappedParameter('mixer.channel2.pan', 0);
    expect(deskChannel).toHaveBeenLastCalledWith({ index: 1, patch: { pan: -1 } });
  });

  it('setzt Master-Lautstärke und generische Worklet-Parameter', () => {
    // TODO 3.5: Pult-Master-Fader nur in den Session-Stand, keine lokale Engine-Wirkung.
    expect(applyMappedParameter('master.volume', 0.8)).toBe(true);
    expect(deskMaster).toHaveBeenCalledWith(0.8);
    expect(masterGain).not.toHaveBeenCalled();
    expect(setMasterVolume).not.toHaveBeenCalled();
    expect(applyMappedParameter('worklet.cc_21', 0.25)).toBe(true);
    expect(setWorkletParam).toHaveBeenCalledWith('cc_21', 0.25);
  });

  it('weist unbekannte Ziele und ungültige Werte ab (kein stiller Engine-Aufruf)', () => {
    expect(applyMappedParameter('mixer.channel99.volume', 0.5)).toBe(false);
    expect(applyMappedParameter('mixer.channel1.gain', 0.5)).toBe(false);
    expect(applyMappedParameter('worklet.', 0.5)).toBe(false);
    expect(applyMappedParameter('master.volume', Number.NaN)).toBe(false);
    expect(setMasterVolume).not.toHaveBeenCalled();
    expect(deskMaster).not.toHaveBeenCalled();
    expect(setWorkletParam).not.toHaveBeenCalled();
  });

  it('dokumentiert genau die Ziele, die der Dispatcher auch annimmt', () => {
    // Jedes dokumentierte Muster muss tatsächlich funktionieren – sonst zeigt
    // die UI Ziele an, die stillschweigend nichts tun.
    for (const { pattern } of SUPPORTED_MAPPING_TARGETS) {
      expect(applyMappedParameter(pattern, 0.5), `Muster ${pattern}`).toBe(true);
    }
  });
});

describe('Deck-Ziele (MIDI-Learn G4)', () => {
  const seen: unknown[] = [];
  const on = (e: Event) => seen.push((e as CustomEvent).detail);
  beforeEach(() => { vi.clearAllMocks(); seen.length = 0; window.addEventListener(DECK_SHORTCUT_EVENT, on); });
  afterEach(() => window.removeEventListener(DECK_SHORTCUT_EVENT, on));

  it('Taste mit Wert 127 (v = 1) löst Hot Cue H aus statt ins Leere zu laufen', () => {
    expect(applyMappedParameter('deck.L.hotCue', 1)).toBe(true);
    // G3: Note-Off (0) ist Loslassen, kein Hot Cue A.
    expect(applyMappedParameter('deck.L.hotCue', 0)).toBe(true);
    expect(seen).toEqual([{ kind: 'hotCue', side: 'L', index: 7, event: 'down' }, { kind: 'hotCue', side: 'L', index: 0, event: 'up' }]);
    expect(deckStub.hotCue).not.toHaveBeenCalled();
  });

  it('Beat-Jump-Regler: v = 1 springt +1 Beat, v = 0 −1 Beat (über den Deck-Handler)', () => {
    expect(applyMappedParameter('deck.R.beatJump', 1)).toBe(true);
    expect(applyMappedParameter('deck.R.beatJump', 0)).toBe(true);
    expect(seen).toEqual([{ kind: 'beatJump', side: 'R', beats: 1 }, { kind: 'beatJump', side: 'R', beats: -1 }]);
    expect(deckStub.beatJump).not.toHaveBeenCalled();
  });

  it('Beat-Jump-Ziele ±1/4/16 wie die CDJ-Tasten', () => {
    for (const n of [1, 4, 16]) {
      expect(applyMappedParameter(`deck.L.beatJumpBack${n}`, 1)).toBe(true);
      expect(applyMappedParameter(`deck.L.beatJumpFwd${n}`, 1)).toBe(true);
    }
    expect(seen.map((d) => (d as { beats: number }).beats)).toEqual([-1, 1, -4, 4, -16, 16]);
    expect(applyMappedParameter('deck.L.beatJumpFwd2', 1)).toBe(false);
  });

  it('Loop In/Out/Toggle gehen an den Deck-Handler statt direkt an den Player', () => {
    applyMappedParameter('deck.L.loopIn', 1);
    applyMappedParameter('deck.L.loopOut', 1);
    applyMappedParameter('deck.L.loopToggle', 1);
    expect(seen).toEqual([{ kind: 'loopIn', side: 'L' }, { kind: 'loopOut', side: 'L' }, { kind: 'reloop', side: 'L' }]);
    expect(deckStub.setLoopIn).not.toHaveBeenCalled();
    expect(deckStub.setLoopOut).not.toHaveBeenCalled();
    expect(deckStub.toggleLoop).not.toHaveBeenCalled();
  });

  it('CUE: drücken/loslassen; Quantisieren schaltet nur beim Drücken', () => {
    applyMappedParameter('deck.R.cue', 1);
    applyMappedParameter('deck.R.cue', 0);
    applyMappedParameter('deck.R.quantize', 1);
    applyMappedParameter('deck.R.quantize', 0);
    expect(seen).toEqual([{ kind: 'cue', side: 'R', event: 'down' }, { kind: 'cue', side: 'R', event: 'up' }, { kind: 'quantize', side: 'R' }]);
    expect(deckStub.cue).not.toHaveBeenCalled();
  });

  it('Play und Key Lock gehen an den Deck-Handler, nicht direkt an den Player', () => {
    applyMappedParameter('deck.L.play', 1);
    applyMappedParameter('deck.L.play', 0);
    applyMappedParameter('deck.L.keyLock', 1);
    applyMappedParameter('deck.L.keyLock', 0);
    expect(seen).toEqual([{ kind: 'play', side: 'L' }, { kind: 'keyLock', side: 'L', on: true }, { kind: 'keyLock', side: 'L', on: false }]);
    expect(deckStub.play).not.toHaveBeenCalled();
    expect(deckStub.setKeyLock).not.toHaveBeenCalled();
  });

  it('Tempo-Fader: Mitte = Pitch 0, Enden = ±1 (Modell E1, in die Session)', () => {
    applyMappedParameter('deck.L.tempo', 0.5);
    applyMappedParameter('deck.L.tempo', 0);
    applyMappedParameter('deck.L.tempo', 1);
    expect(seen.map((d) => (d as { pitch: number }).pitch)).toEqual([0, -1, 1]);
    expect(deckStub.setRate).not.toHaveBeenCalled();
  });
});

describe('Tasten und Pads eines Controllers (G4)', () => {
  const seen: unknown[] = [];
  const on = (e: Event) => seen.push((e as CustomEvent).detail);
  beforeEach(() => { seen.length = 0; window.addEventListener(DECK_SHORTCUT_EVENT, on); });
  afterEach(() => window.removeEventListener(DECK_SHORTCUT_EVENT, on));

  it('jedes Pad hat seinen eigenen Hot Cue, auch bei leisem Anschlag', () => {
    applyMappedParameter('deck.L.hotCueC', 0.05);
    applyMappedParameter('deck.L.hotCueC', 0);
    expect(seen).toEqual([{ kind: 'hotCue', side: 'L', index: 2, event: 'down' }, { kind: 'hotCue', side: 'L', index: 2, event: 'up' }]);
    expect(applyMappedParameter('deck.L.hotCueI', 1)).toBe(false);
  });

  it('Loslassen löst keine zweite Aktion aus (sonst Reloop nach EXIT, doppelter Beat Jump)', () => {
    for (const t of ['loopIn', 'loopOut', 'loopToggle', 'loopHalve', 'loopDouble', 'beatJumpFwd16', 'beatJumpBack4', 'play', 'quantize', 'master']) {
      seen.length = 0;
      applyMappedParameter(`deck.L.${t}`, 0.2);
      applyMappedParameter(`deck.L.${t}`, 0);
      expect(seen, t).toHaveLength(1);
    }
  });
});

describe('Studio-weite Anwendung (useControlMappings)', () => {
  const seen: Array<{ kind: string; event?: string }> = [];
  const notices: string[] = [];
  const on = (e: Event) => seen.push((e as CustomEvent).detail);
  const onNotice = (e: Event) => notices.push((e as CustomEvent).detail);
  const midi = new EventTarget() as EventTarget & { id: string };
  midi.id = 'port-1';
  const send = (...bytes: number[]) => midi.dispatchEvent(Object.assign(new Event('midimessage'), { data: new Uint8Array(bytes) }));

  beforeEach(async () => {
    seen.length = 0; notices.length = 0;
    window.addEventListener(DECK_SHORTCUT_EVENT, on);
    window.addEventListener(DECK_NOTICE_EVENT, onNotice);
    Object.defineProperty(navigator, 'requestMIDIAccess', {
      configurable: true, value: vi.fn(async () => ({ inputs: new Map([['port-1', midi]]), outputs: new Map(), onstatechange: null })),
    });
    const rule = { sourceProtocol: 'midi' as const, kind: 'absolute' as const };
    await mappingStore.replaceAll([
      { ...rule, id: 'pad', parameter: 12, message: 'note', target: 'deck.L.hotCueA' },
      { ...rule, id: 'fader', parameter: 12, message: 'cc', target: 'mixer.channel3.volume' },
    ]);
  });
  afterEach(() => {
    controlHub.disconnectAll();
    window.removeEventListener(DECK_SHORTCUT_EVENT, on);
    window.removeEventListener(DECK_NOTICE_EVENT, onNotice);
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, 'requestMIDIAccess');
  });

  it('jede Nachricht wirkt einzeln; Note-Off mit Release-Velocity ist Loslassen; Note und CC gleicher Nummer sind getrennt', async () => {
    renderHook(() => useControlMappings());
    await connectMidiMappings();
    send(0x90, 12, 40); send(0x80, 12, 64); // im selben Takt, wie bei einem kurzen Druck
    expect(seen.map((a) => a.event)).toEqual(['down', 'up']);
    expect(deskChannel).not.toHaveBeenCalled();
  });

  it('Kanalregler nur für den mixerMONK-Halter, sonst sichtbarer Hinweis', async () => {
    renderHook(() => useControlMappings());
    await connectMidiMappings();
    send(0xb0, 12, 127);
    expect(deskChannel).not.toHaveBeenCalled();
    expect(notices).toEqual([DENIED_NOTICE]);
    vi.spyOn(webRTCManager, 'isMainOutOwner', 'get').mockReturnValue(true);
    send(0xb0, 12, 127);
    expect(deskChannel).toHaveBeenCalledWith({ index: 2, patch: { fader: 1 } });
    expect(seen).toEqual([]);
  });

  it('Worklet-Parameter nur für den dspMONK-Halter, sonst sichtbarer Hinweis', async () => {
    await mappingStore.replaceAll([{ sourceProtocol: 'midi', kind: 'absolute', id: 'w', parameter: 21, message: 'cc', target: 'worklet.cutoff' }]);
    renderHook(() => useControlMappings());
    await connectMidiMappings();
    setPluginSettingsHolderCheck(() => false);
    send(0xb0, 21, 127);
    expect(setWorkletParam).not.toHaveBeenCalled();
    expect(notices).toEqual([DENIED_NOTICE]);
    setPluginSettingsHolderCheck((id) => id === 'dsp');
    send(0xb0, 21, 127);
    setPluginSettingsHolderCheck(() => false);
    expect(setWorkletParam).toHaveBeenCalledWith('cutoff', 1);
    expect(notices).toHaveLength(1);
  });

  it('fragt beim Start nicht nach MIDI und meldet sich beim Verlassen ab', async () => {
    const { unmount } = renderHook(() => useControlMappings());
    await act(async () => { await Promise.resolve(); });
    expect(navigator.requestMIDIAccess).not.toHaveBeenCalled();
    await connectMidiMappings();
    unmount();
    send(0x90, 12, 40);
    expect(seen).toEqual([]);
  });
});

describe('Learn-Hook (useMapping)', () => {
  it('lernt eine Regel aus einem ControlEvent und persistiert sie', async () => {
    const { result } = renderHook(() => useMapping());

    await act(async () => {
      result.current.setTarget('mixer.channel4.volume');
      result.current.setKind('absolute');
    });
    await act(async () => {
      await result.current.addFrom(ccEvent(21, 64));
    });

    expect(result.current.rules).toHaveLength(1);
    const rule = result.current.rules[0];
    expect(rule.parameter).toBe(21);
    expect(rule.sourceProtocol).toBe('midi');
    expect(rule.channel).toBe(1);
    expect(rule.target).toBe('mixer.channel4.volume');
    expect(rule.kind).toBe('absolute');
    expect(result.current.lastLearned?.parameter).toBe(21);
    expect(result.current.error).toBeNull();

    // Persistenz-Contract: der Store serialisiert die Regel vollständig
    // (der eigentliche Storage-Adapter ist austauschbar, daher wird hier die
    // Store-Sicht geprüft statt eines konkreten Backends).
    expect(mappingStore.exportJson()).toContain('mixer.channel4.volume');
    expect(mappingStore.engineRef.getRule(rule.id)?.target).toBe('mixer.channel4.volume');
  });

  it('mappt Events ohne sie zu lernen', async () => {
    const { result } = renderHook(() => useMapping());
    await act(async () => {
      await result.current.addFrom(ccEvent(21, 64));
    });

    const mapped = result.current.map(ccEvent(21, 127));
    expect(mapped.length).toBeGreaterThan(0);
    expect(mapped[0].target).toBe(result.current.rules[0].target);
    // Ein Event für einen nicht gelernten Parameter bleibt ohne Wirkung.
    expect(result.current.map(ccEvent(99, 127))).toEqual([]);
  });

  it('entfernt Regeln wieder', async () => {
    const { result } = renderHook(() => useMapping());
    await act(async () => {
      await result.current.addFrom(ccEvent(21, 64));
    });
    const id = result.current.rules[0].id;

    await act(async () => {
      await result.current.remove(id);
    });
    expect(result.current.rules).toHaveLength(0);
  });
});
