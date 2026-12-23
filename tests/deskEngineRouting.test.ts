// @vitest-environment jsdom
/**
 * Pult-Belegung in der Engine (Prüfung 2026-12-22): Titel, Plugin-Samples und Hörprobe
 * teilen sich acht Busse. Was zu spät dekodiert, darf nie auf einem fremden Bus landen,
 * und nach STOP startet nichts mehr nach.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { audioEngine } from '../src/utils/audioEngine';
import type { TrackType } from '../src/types';

type Any = Record<string, any>;
const e = audioEngine as unknown as Any;
const buf = (name: string, duration = 100) => ({ name, numberOfChannels: 1, length: 8, duration, sampleRate: 48000, getChannelData: () => new Float32Array(8), copyFromChannel: () => {} }) as unknown as AudioBuffer;
const buffers: Record<string, AudioBuffer> = {};
let gates: Record<string, () => void> = {};
let clock = 0;
const sent: string[] = [];
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

/** Dekodieren dauert, bis der Test `gates[url]()` ruft; danach kommt der Titel aus dem Cache. */
const get = (url: string) => new Promise((res) => {
  const done = () => res({ get: () => (buffers[url] ??= buf(url)) });
  if (buffers[url]) done(); else gates[url] = () => { buffers[url] ??= buf(url); done(); };
});

beforeEach(() => {
  e.setChannelGain = () => {};
  audioEngine.setMainHolderActive(true);
  audioEngine.setDeskRouting([], []);
  audioEngine.stopPreview();
  gates = {}; for (const k of Object.keys(buffers)) delete buffers[k];
  sent.length = 0; clock = 0;
  e.trackSampleUrl = {}; e.samplePlayers = {}; e.parkedSampleUrl.clear(); e.beatGrids.clear(); e.beatGridBuffer.clear();
  e.ensureInitialized = async () => {};
  e.ensureChannelNode = () => {};
  e.connectV2LiveOutput = async () => true;
  e.musicBuffers.get = get;
  e.samplePreview.deps.createPlayerFromBuffer = (b: { get: () => AudioBuffer }) => ({ buffer: b, volume: { rampTo() {} }, start() {}, stop() {} });
  e.samplePreview.deps.decodeToV2 = (url: string, on: (b: AudioBuffer) => void) => { void get(url).then((b) => on((b as { get: () => AudioBuffer }).get())); };
  e.v2Samples.bridgeAudioBuffer = (t: string, b: { name: string }) => { sent.push(`assign ${t} ${b.name}`); return true; };
  const sink = e.v2LiveSink;
  sink.getAudioContext = () => ({ currentTime: clock });
  sink.startDeckSample = (t: string, o: { offset: number }, deck?: number) => { sent.push(`start ${t} ${o.offset.toFixed(1)}${deck === undefined ? '' : ` deck${deck}`}`); return true; };
  sink.triggerSample = (t: string) => { sent.push(`trigger ${t}`); return true; };
  sink.clearChannelSample = (t: string) => { sent.push(`clear ${t}`); return true; };
  sink.stopSample = (t: string) => { sent.push(`stop ${t}`); return true; };
});

const title = async (t: TrackType, url: string) => { const p = audioEngine.loadTitle(t, url); gates[url]?.(); await p; };

describe('Titel gegen Plugin-Sample', () => {
  it('ein noch ladendes Plugin-Sample überschreibt den Titel nicht und kommt danach zurück', async () => {
    const plugin = audioEngine.loadTrackSample('channel1', 'pad.wav');
    await flush();
    audioEngine.setDeskRouting(['channel1'], ['channel1']);
    await title('channel1', 'song.mp3');
    gates['pad.wav'](); await plugin; await flush();
    expect(audioEngine.getTrackSampleUrl('channel1')).toBe('song.mp3');
    audioEngine.setDeskRouting([], []);
    await flush();
    expect(audioEngine.getTrackSampleUrl('channel1')).toBe('pad.wav');
  });

  it('jeder Titel bekommt sein eigenes Beat-Raster, auch auf demselben Bus', async () => {
    const { beatWorkerBridge } = await import('../src/audio/beat/beatWorkerBridge').catch(() => ({ beatWorkerBridge: null as never }));
    const spy = vi.spyOn(beatWorkerBridge, 'analyzeBuffer');
    spy.mockResolvedValueOnce({ bpm: 120 } as never).mockResolvedValueOnce({ bpm: 140 } as never);
    audioEngine.setDeskRouting(['channel1'], ['channel1']);
    await title('channel1', 'a.mp3'); await flush();
    expect(audioEngine.getBeatGrid('channel1')?.bpm).toBe(120);
    await title('channel1', 'b.mp3'); await flush();
    expect(audioEngine.getBeatGrid('channel1')?.bpm).toBe(140);
    spy.mockRestore();
  });

  it('zieht ein Titel auf einen anderen Bus, läuft er dort an derselben Stelle weiter', async () => {
    audioEngine.setDeskRouting(['channel1'], ['channel1']);
    await title('channel1', 'song.mp3');
    audioEngine.bindDeck('L', 'channel1');
    audioEngine.deckPlay('L');
    // ▶ am Kanal steuert dasselbe Deck: kein zweiter Start neben der laufenden Wiedergabe.
    audioEngine.triggerDesk('channel1'); await flush();
    expect(sent.filter((x) => /^(start|trigger)/.test(x))).toEqual(['start channel1 0.0 deck0']);
    clock = 12;
    const resume = audioEngine.carryTitle('channel1');
    audioEngine.setDeskRouting(['channel1', 'channel2'], ['channel2']);
    expect(audioEngine.getDeckPlayer('L').getState().playing).toBe(false);
    expect(await audioEngine.loadTitle('channel2', 'song.mp3')).toBe(true);
    sent.length = 0;
    resume('channel2');
    expect(sent.filter((x) => x.startsWith('start'))).toEqual(['start channel2 12.0 deck0']);
    expect(audioEngine.getDeckPlayer('L').getState().playing).toBe(true);
    audioEngine.stop();
    audioEngine.bindDeck('L', null);
  });
});

describe('Ein Titel, eine Wiedergabe', () => {
  it('ohne Deck: ▶ am Kanal zieht mit um; PLAY am Deck übernimmt, statt doppelt zu spielen', async () => {
    audioEngine.setDeskRouting(['channel1'], ['channel1']);
    await title('channel1', 'song.mp3');
    audioEngine.triggerDesk('channel1'); await flush();
    clock = 5;
    const resume = audioEngine.carryTitle('channel1');
    audioEngine.setDeskRouting(['channel2'], ['channel2']);
    await audioEngine.loadTitle('channel2', 'song.mp3');
    resume('channel2');
    expect(sent.at(-1)).toBe('start channel2 5.0');
    audioEngine.bindDeck('R', 'channel2');
    audioEngine.deckPlay('R');
    expect(sent.at(-1)).toContain('deck1');
    expect(sent).toContain('stop channel2');
    audioEngine.stopDesk('channel2');
    expect(audioEngine.getDeckPlayer('R').getState().playing).toBe(false);
    audioEngine.bindDeck('R', null);
  });

  it('■ direkt nach ▶ und die Abgabe des Mixers lassen nichts weiterlaufen', async () => {
    audioEngine.setDeskRouting(['channel1'], ['channel1']);
    await title('channel1', 'song.mp3');
    let open: (v: boolean) => void = () => {};
    e.connectV2LiveOutput = () => new Promise<boolean>((r) => { open = r; });
    audioEngine.triggerDesk('channel1');
    audioEngine.stopDesk('channel1');
    sent.length = 0;
    open(true); await flush();
    expect(sent).toEqual([]);
    audioEngine.bindDeck('L', 'channel1');
    audioEngine.deckPlay('L');
    audioEngine.setMainHolderActive(false);
    expect(audioEngine.getDeckPlayer('L').getState().playing).toBe(false);
    audioEngine.bindDeck('L', null);
  });
});

describe('STOP gewinnt', () => {
  it('eine noch dekodierende Hörprobe startet nach STOP nicht', async () => {
    audioEngine.previewSample('channel5', undefined, 'probe.mp3');
    await flush();
    audioEngine.stop();
    sent.length = 0;
    gates['probe.mp3'](); await flush();
    expect(sent.filter((x) => /^(start|trigger)/.test(x))).toEqual([]);
  });

  it('▶ am Kanal, dann STOP während des Aufbaus: der Titel bleibt still', async () => {
    audioEngine.setDeskRouting(['channel1'], ['channel1']);
    await title('channel1', 'song.mp3');
    let open: (v: boolean) => void = () => {};
    e.connectV2LiveOutput = () => new Promise<boolean>((r) => { open = r; });
    audioEngine.triggerDesk('channel1');
    audioEngine.stop();
    sent.length = 0;
    open(true); await flush();
    expect(sent.filter((x) => /^(start|trigger)/.test(x))).toEqual([]);
  });

  it('STOP des Halters hält auch die Quellen an, die ein anderes Gerät liefert', () => {
    audioEngine.setMainHolderActive(false);
    e.backendMainSourceChannels.add('channel4');
    const clockState = (playing: boolean, anchorServerMs: number) => ({ playing, bpm: 120, anchorServerMs, anchorStep: 0, stepCount: 16 as const, epoch: 1 });
    audioEngine.followSharedClock(clockState(false, 1));
    sent.length = 0;
    audioEngine.followSharedClock(clockState(false, 1));
    expect(sent).toEqual([]);
    audioEngine.followSharedClock(clockState(false, 2));
    expect(sent).toEqual(['stop channel4']);
    e.backendMainSourceChannels.clear();
    audioEngine.followSharedClock(null);
  });
});

describe('Hörprobe bleibt privat', () => {
  it('danach liegt sie nicht mehr auf dem Bus der Quelle', async () => {
    audioEngine.previewSample('channel5', undefined, 'probe.mp3');
    await flush(); gates['probe.mp3'](); await flush();
    const bus = audioEngine.getPreviewTrack();
    expect(audioEngine.isPreviewing('probe.mp3')).toBe(true);
    audioEngine.stopPreview();
    expect(sent.at(-1)).toBe(`clear ${bus}`);
    expect(audioEngine.isPreviewing('probe.mp3')).toBe(false);
  });

  it('ohne Mixer nie auf einem Bus, den dieses Gerät in den Hauptmix liefert', () => {
    audioEngine.setMainHolderActive(false);
    e.backendMainSourceChannels.add('channel5');
    audioEngine.previewSample('channel5', undefined, 'probe.mp3');
    expect(audioEngine.getPreviewTrack()).not.toBeNull();
    expect(audioEngine.getPreviewTrack()).not.toBe('channel5');
    e.backendMainSourceChannels.clear();
    audioEngine.stopPreview();
  });
});

describe('Ruhe-Stummschaltung', () => {
  it('schaltet laufende Titel nicht stumm, wenn das letzte Plugin ausgeht oder die Sitzung neu geladen wird', () => {
    const set = vi.fn(), had = e.masterVolume;
    e.masterVolume = { volume: { setTargetAtTime: set } };
    audioEngine.setIdleSilence(true);
    expect(set.mock.lastCall?.[0]).toBe(-Infinity);
    audioEngine.setDeskRouting(['channel1'], ['channel1']);
    expect(set.mock.lastCall?.[0]).toBeGreaterThan(-60);
    audioEngine.setIdleSilence(true);
    expect(set.mock.lastCall?.[0]).toBeGreaterThan(-60);
    audioEngine.setDeskRouting([], []);
    expect(set.mock.lastCall?.[0]).toBe(-Infinity);
    e.masterVolume = had;
  });
});
