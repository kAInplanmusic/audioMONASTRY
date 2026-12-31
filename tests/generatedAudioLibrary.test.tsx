// @vitest-environment jsdom
/**
 * AM-23 · Von der KI-Antwort bis in Bibliothek und Mischpult.
 *
 * Echt: die Plugin-Oberflächen, die Bibliothek (SampleProvider), der Chunk-Upload und die
 * Upload-Routen samt Server-Ablage. Fixture: nur die KI-Antworten und das Pult als Abnehmer.
 */
import React from 'react';
import express from 'express';
import http from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ demucs: vi.fn(), bands: vi.fn(), loadTrackSample: vi.fn(),
  handoff: vi.fn(async (_a: string, _p: Record<string, unknown>, _id?: string) => ({ ok: true })), seconds: null as number | null }));
vi.mock('../src/components/UndoRedoControls', () => ({ UndoRedoControls: () => null }));
vi.mock('../src/hooks/usePluginState', () => ({ usePluginState: () => ({ lockStatus: { active: false } }) }));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'test-user', requestHandoff: m.handoff } }));
vi.mock('../src/utils/audioAnalyzer', async (orig) => ({ ...(await orig<Record<string, unknown>>()), audibleSeconds: async () => m.seconds }));
vi.mock('../src/context/AudioContext', () => ({ useAudio: () => ({ audioContext: null }) }));
vi.mock('../src/ai/localDemucs', () => ({ separateStemsWithDemucs: m.demucs }));
vi.mock('../src/utils/stemSplitter', () => ({ splitStemsLocally: m.bands }));
vi.mock('../src/utils/audioEngine', () => ({
  audioEngine: {
    getBpm: () => 128, previewSynthesizedSample: vi.fn(), triggerEvent: vi.fn(), ingestAudioSources: vi.fn(),
    loadTrackSample: m.loadTrackSample, isMainHolderActive: () => false,
    readMeterValues: () => null, readWaveform: () => null,
  },
}));

const mediaDir = await mkdtemp(path.join(tmpdir(), 'am-gen-media-'));
const chunkDir = await mkdtemp(path.join(tmpdir(), 'am-gen-chunks-'));
process.env.AUDIOMONASTRY_MEDIA_DIR = mediaDir;
process.env.UPLOAD_CHUNK_DIR = chunkDir;
const { registerUploadRoutes } = await import('../server/routes/uploadRoutes');
const { SampleProvider, useSamples } = await import('../src/context/SampleContext');
const { VoiceMonkPanel } = await import('../src/components/VoiceMonkPanel');
const { VoiceGenTerminal } = await import('../src/components/VoiceGenTerminal');
const { SongMonkTerminal } = await import('../src/components/SongMonkTerminal');
const { SoundTerminal } = await import('../src/components/SoundTerminal');
const { StemExtractorTerminal } = await import('../src/components/StemExtractorTerminal');
const { loadTitleOnDesk, onDeskLoadTitle } = await import('../src/core/mixer/deskLoad');
type Sample = import('../src/data/samples').AudioSample;

/** Kleines gültiges WAV; `marker` macht jede Datei unterscheidbar. */
function wav(marker: number, bytes = 4096): Uint8Array {
  const buf = Buffer.alloc(44 + bytes, marker);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + bytes, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(48000, 24);
  buf.writeUInt32LE(96000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(bytes, 40);
  return new Uint8Array(buf);
}
const audio = (marker: number, bytes?: number) => new Response(wav(marker, bytes), { status: 200, headers: { 'Content-Type': 'audio/wav' } });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const realFetch = globalThis.fetch;
let server: http.Server;
let base = '';
const blobs = new Map<string, Blob>();
/** Antwort der KI-Seite je Route; alles andere geht an den echten Server. */
let ai: Record<string, (init: RequestInit) => Response | Promise<Response>> = {};
const seen: { library: Sample[] } = { library: [] };
let desk: { name: string; url: string; channel: number }[] = [];
let offDesk = () => {};

function Probe() {
  const { samples } = useSamples();
  React.useEffect(() => { seen.library = samples; }, [samples]);
  return null;
}
const mount = (ui: React.ReactNode) => render(<SampleProvider><Probe />{ui}</SampleProvider>);
const generated = (tag: string) => seen.library.filter((s) => s.tags?.includes(tag));
const serverList = async () => ((await (await realFetch(`${base}/api/library/uploads`)).json()) as { samples: Sample[] }).samples;
const stored = async (tag: string): Promise<Sample> => {
  await waitFor(() => expect(generated(tag)[0]?.url).toMatch(/^\/api\/media\/uploads\//), { timeout: 10_000 });
  return generated(tag)[0];
};
const bytes = async (url: string) => Buffer.from(await (await realFetch(`${base}${url}`)).arrayBuffer());

beforeAll(async () => {
  const app = express();
  registerUploadRoutes(app, { getMasterPlayerUrl: () => 'http://127.0.0.1:1', parseMultipartStream: () => Promise.reject(new Error('nicht benutzt')) });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(mediaDir, { recursive: true, force: true });
  await rm(chunkDir, { recursive: true, force: true });
});
beforeEach(async () => {
  await rm(mediaDir, { recursive: true, force: true });
  await mkdir(mediaDir, { recursive: true });
  m.seconds = null; m.handoff.mockClear();
  ai = {}; seen.library = []; desk = []; blobs.clear();
  let n = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => { const u = `blob:test/${++n}`; blobs.set(u, b as Blob); return u; });
  vi.stubGlobal('Audio', class { volume = 1; addEventListener() {} pause() {} play() { return Promise.resolve(); } });
  vi.stubGlobal('fetch', async (input: string, init: RequestInit = {}) => {
    if (blobs.has(input)) { const b = blobs.get(input)!; return { ok: true, blob: async () => b } as Response; }
    const url = new URL(input, base);
    for (const [route, answer] of Object.entries(ai)) if (url.pathname.startsWith(route)) return answer(init);
    // jsdom-Blobs kennt das Node-fetch nicht: als Bytes weiterreichen.
    const body = init.body instanceof Blob ? new Uint8Array(await new Response(await toBuffer(init.body)).arrayBuffer()) : init.body;
    return realFetch(`${base}${url.pathname}${url.search}`, { ...init, body, signal: undefined });
  });
  offDesk = onDeskLoadTitle(({ track, channel }) => {
    desk.push({ name: track.name, url: track.url, channel: channel ?? desk.length });
    return { channel: desk.length - 1, bus: `channel${desk.length}` as never, ready: Promise.resolve(true) };
  });
});
afterEach(() => { cleanup(); offDesk(); vi.unstubAllGlobals(); vi.restoreAllMocks(); m.demucs.mockReset(); m.bands.mockReset(); });

function toBuffer(blob: Blob): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}
/** jsdom-`Blob` mit echtem Inhalt (die KI-Antwort kommt sonst als Node-Blob an). */
const jsdomBlob = (r: Response): Response => Object.assign(r, { blob: async () => new Blob([await r.arrayBuffer()], { type: 'audio/wav' }) });

describe('voiceMONK → Bibliothek → Mischpult', () => {
  it.each([
    ['Sprechen', '/api/voice/tts', 'tts'],
    ['Singen', '/api/voice/sing', 'singing'],
    ['Song', '/api/voice/song', 'song'],
  ])('%s: Datei liegt danach bytegleich auf dem Server und lässt sich auflegen', async (button, route, tag) => {
    ai[route] = () => jsdomBlob(audio(65));
    mount(<VoiceMonkPanel userId="u" />);
    fireEvent.click(screen.getByRole('button', { name: button }));
    const sample = await stored(tag);
    expect(sample.tags).toContain('ai');
    expect((await bytes(sample.url!)).equals(Buffer.from(wav(65)))).toBe(true);
    expect((await serverList()).some((s) => s.url === sample.url && s.tags?.includes(tag))).toBe(true);
    expect(typeof loadTitleOnDesk({ track: { id: sample.id, name: sample.name, artist: '', url: sample.url! } })).toBe('object');
    expect(desk[0].url).toBe(sample.url);
  });

  it('KI antwortet nicht rechtzeitig: der Ersatzklang ist in der Bibliothek und auf dem Server gekennzeichnet', async () => {
    ai['/api/voice/tts'] = () => json(502, { error: 'tts fehlgeschlagen', code: 'UPSTREAM_FAILED' });
    mount(<VoiceMonkPanel userId="u" />);
    fireEvent.click(screen.getByRole('button', { name: 'Sprechen' }));
    const sample = await stored('tts');
    expect(sample.name).toContain('ohne KI');
    expect(sample.description).toContain('Ersatzklang ohne KI');
    expect((await serverList()).find((s) => s.url === sample.url)?.tags).toContain('ohne-ki');
  });

  it('kein Pod: klarer Fehler, kein Ersatzklang', async () => {
    ai['/api/voice/'] = () => json(503, { error: 'KI-Server für diese Aufgabe ist nicht erreichbar.', code: 'POD_UNAVAILABLE' });
    mount(<VoiceMonkPanel userId="u" />);
    for (const name of ['Sprechen', 'Singen', 'Song']) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/nicht erreichbar/);
      await waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
    }
    expect(generated('voicemonk')).toHaveLength(0);
  });

  it('GENERATE VOCAL legt die KI-Datei ab, ohne Datei entsteht kein stummer Eintrag', async () => {
    ai['/api/voice/tts'] = () => jsdomBlob(audio(66));
    mount(<VoiceGenTerminal />);
    fireEvent.click(screen.getByRole('button', { name: 'GENERATE VOCAL' }));
    const sample = await stored('Vocal');
    expect((await bytes(sample.url!)).equals(Buffer.from(wav(66)))).toBe(true);
    cleanup();

    // Nur Browser-Sprache: gesprochen wird, aber es gibt keine Datei.
    ai = { '/api/voice/tts': () => json(503, { error: 'tts: keine Voice-Runtime konfiguriert' }), '/api/generate-voice': () => json(200, { status: 'local', url: '' }) };
    const said: Record<string, unknown>[] = [];
    vi.stubGlobal('SpeechSynthesisUtterance', class { onend?: () => void; constructor(public text: string) {} });
    Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: { getVoices: () => [], cancel() {}, speak: (u: { onend?: () => void }) => { said.push({ ...u }); u.onend?.(); } } });
    mount(<VoiceGenTerminal />);
    fireEvent.change(screen.getByLabelText('Voice Model'), { target: { value: 'DISTORTED_DEMON' } });
    fireEvent.click(screen.getByRole('button', { name: 'Singing' }));
    fireEvent.click(screen.getByRole('button', { name: 'GENERATE VOCAL' }));
    await screen.findByText(/keine Datei/);
    // Stimme und Vortragsart kommen an, beim Wiederholen genauso.
    fireEvent.change(screen.getByLabelText('Voice Model'), { target: { value: 'AI_NEWSCASTER' } });
    fireEvent.click(screen.getByRole('button', { name: 'Take abspielen' }));
    expect(said).toHaveLength(2);
    for (const u of said) expect(u).toMatchObject({ pitch: expect.closeTo(0.3), rate: expect.closeTo(0.525) });
    expect(generated('Vocal')).toHaveLength(0);
    Reflect.deleteProperty(window, 'speechSynthesis');
  });
});

describe('Für den DJ', () => {
  const song = () => {
    mount(<SongMonkTerminal />);
    fireEvent.change(screen.getByLabelText('Song-Prompt'), { target: { value: 'Dunkler Techno' } });
    fireEvent.click(screen.getByRole('button', { name: 'Song generieren' }));
  };

  it('ein fertiger Song liegt einmal in der Bibliothek und einmal beim DJ, mit Server-Adresse', async () => {
    m.seconds = 12.4;
    ai['/api/song/generate'] = () => jsdomBlob(audio(80));
    song();
    const sample = await stored('songmonk');
    await waitFor(() => expect(m.handoff).toHaveBeenCalledTimes(1));
    expect(m.handoff.mock.calls[0]).toEqual(['propose', expect.objectContaining({ origin: 'song', audio: expect.objectContaining({ url: sample.url, seconds: 12.4 }) }), 'song']);
    expect(generated('songmonk')).toHaveLength(1);
    expect((await serverList()).filter((s) => s.url === sample.url)).toHaveLength(1);
  });

  it('eine Stimme liegt beim DJ', async () => {
    m.seconds = 2;
    ai['/api/voice/tts'] = () => jsdomBlob(audio(81));
    mount(<VoiceMonkPanel userId="u" />);
    fireEvent.click(screen.getByRole('button', { name: 'Sprechen' }));
    const sample = await stored('tts');
    await waitFor(() => expect(m.handoff).toHaveBeenCalledTimes(1));
    expect(m.handoff.mock.calls[0]).toEqual(['propose', expect.objectContaining({ origin: 'voice', audio: expect.objectContaining({ url: sample.url }) }), 'voice']);
  });

  it('stumme oder leere Antwort: kein Eintrag, nirgends', async () => {
    m.seconds = 0;
    ai['/api/song/generate'] = () => jsdomBlob(audio(0));
    song();
    expect(await screen.findByText(/kein Ton/)).toBeTruthy();
    expect(generated('songmonk')).toHaveLength(0);
    expect(await serverList()).toHaveLength(0);
    expect(m.handoff).not.toHaveBeenCalled();
  });

  it('nicht gespeichert: der DJ bekommt nichts angeboten', async () => {
    m.seconds = 5;
    ai['/api/song/generate'] = () => jsdomBlob(audio(82));
    ai['/api/upload'] = () => json(507, { error: 'Speicher voll' });
    ai['/api/library'] = () => json(507, { error: 'Speicher voll' });
    song();
    expect(await screen.findByText(/Nicht gespeichert/, {}, { timeout: 15_000 })).toBeTruthy();
    expect(m.handoff).not.toHaveBeenCalled();
  });
});

describe('songMONK und soundMONK', () => {
  it('großer Song (12 MB) geht in Teilen vollständig auf den Server', async () => {
    const size = 12 * 1024 * 1024;
    ai['/api/song/generate'] = () => jsdomBlob(audio(67, size));
    mount(<SongMonkTerminal />);
    fireEvent.change(screen.getByLabelText('Song-Prompt'), { target: { value: 'Dunkler Techno' } });
    fireEvent.click(screen.getByRole('button', { name: 'Song generieren' }));
    const sample = await stored('songmonk');
    expect((await bytes(sample.url!)).equals(Buffer.from(wav(67, size)))).toBe(true);
  });

  it('Song-Zeitüberschreitung: Meldung, kein Eintrag', async () => {
    ai['/api/song/generate'] = () => json(504, { error: 'timeout' });
    mount(<SongMonkTerminal />);
    fireEvent.change(screen.getByLabelText('Song-Prompt'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Song generieren' }));
    expect((await screen.findByText(/✗ KI-Dienst antwortet nicht \(504\)/))).toBeTruthy();
    expect(generated('songmonk')).toHaveLength(0);
  });

  it('Sound aus der KI liegt auf dem Server; der lokale Ersatz ist gekennzeichnet', async () => {
    ai['/api/sound/generate'] = () => jsdomBlob(audio(68));
    mount(<SoundTerminal />);
    fireEvent.click(screen.getByRole('button', { name: 'Erzeugen' }));
    const sample = await stored('soundmonk');
    expect(sample.tags).not.toContain('ohne-ki');
    ai['/api/sound/generate'] = () => json(502, { error: 'x', code: 'UPSTREAM_FAILED' });
    fireEvent.click(await screen.findByRole('button', { name: 'Erzeugen' }));
    await waitFor(() => expect(generated('ohne-ki')).toHaveLength(1));
    expect(generated('ohne-ki')[0].description).toMatch(/^Ersatzklang ohne KI \(KI-Dienst meldet HTTP 502\)/);
  });
});

describe('stemMONK', () => {
  const FIVE = ['vocals', 'lows', 'mids', 'highs', 'melody'];
  const start = async (provider?: string, size = 8) => {
    const view = mount(<StemExtractorTerminal />);
    const input = view.container.querySelector('input[type=file]') as HTMLInputElement;
    const file = new File([new Uint8Array(8)], 'song.wav', { type: 'audio/wav' });
    Object.defineProperty(file, 'size', { value: size });
    if (provider) fireEvent.click(screen.getByText(provider));
    fireEvent.change(input, { target: { files: [file] } });
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    fireEvent.click(screen.getByRole('button', { name: 'Run Extraction' }));
  };
  const status = { provider: 'rp5', serverActive: true, rp5Active: true, estimateUsdPerSong: 0, maxUploadMb: 100 };

  it('Server-Trennung: jeder Stem auf einem eigenen Pultkanal und einmal in der Bibliothek', async () => {
    ai['/api/stem/status'] = () => json(200, status);
    ai['/api/separate-stems'] = () => json(200, {
      status: 'success', provider: 'rp5', mode: '5stem', model: 'bs-roformer-sw-6stem', melodyAvailable: true,
      stems: Object.fromEntries(FIVE.map((k) => [k, `/api/media/uploads/${k}.wav`])),
      library: FIVE.map((k) => ({ id: `s-${k}`, key: k, name: `song_${k}`, category: 'mids', description: k, url: `/api/media/uploads/${k}.wav`, tags: ['stem-fixture'] })),
    });
    await start();
    await waitFor(() => expect(generated('stem-fixture')).toHaveLength(5));
    expect(desk.map((d) => d.url)).toEqual(FIVE.map((k) => `/api/media/uploads/${k}.wav`));
    expect(new Set(desk.map((d) => d.channel)).size).toBe(5);
  });

  it('DSP-Rückfall: Kennzeichnung übersteht das Neuladen (Schlagwort auf dem Server)', async () => {
    m.demucs.mockResolvedValue(null);
    m.bands.mockImplementation(async () => Object.fromEntries(FIVE.map((k, i) => [k, URL.createObjectURL(new Blob([wav(70 + i)], { type: 'audio/wav' }))])));
    ai['/api/stem/status'] = () => json(200, status);
    await start('LOKAL');
    await waitFor(() => expect(generated('dsp-notfall').length).toBeGreaterThan(0));
    await waitFor(() => expect(generated('dsp-notfall').every((s) => s.url?.startsWith('/api/media/uploads/'))).toBe(true), { timeout: 10_000 });
    expect((await serverList()).filter((s) => s.tags?.includes('dsp-notfall') && s.tags.includes('ohne-ki'))).toHaveLength(generated('dsp-notfall').length);
    expect(generated('dsp-notfall')[0].description).toContain('keine KI-Trennung');
  });

  it('Abbruch während der lokalen Trennung: nichts landet auf Pult oder Bibliothek', async () => {
    let done: (v: unknown) => void = () => {};
    m.demucs.mockImplementation(() => new Promise((r) => { done = r; }));
    ai['/api/stem/status'] = () => json(200, status);
    await start('LOKAL');
    await waitFor(() => expect(m.demucs).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: /Click to Cancel/ }));
    await act(async () => { done({ vocals: 'blob:v', drums: 'blob:d', bass: 'blob:b', other: 'blob:o' }); await new Promise((r) => setTimeout(r, 20)); });
    expect(desk).toHaveLength(0);
    expect(m.bands).not.toHaveBeenCalled();
    expect(seen.library.filter((s) => s.type === 'Stem')).toHaveLength(0);
  });

  it('zu große Datei: Grund sofort, kein Hochladen', async () => {
    m.demucs.mockResolvedValue(null);
    const upload = vi.fn(() => json(200, {}));
    ai['/api/stem/status'] = () => json(200, status);
    ai['/api/separate-stems'] = upload;
    await start(undefined, 200 * 1024 * 1024);
    expect(await screen.findByText(/zu groß für die Server-Trennung \(max\. 100 MB\)/)).toBeTruthy();
    expect(upload).not.toHaveBeenCalled();
  });
});
