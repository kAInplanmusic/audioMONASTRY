import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import {
  TRACK_ANALYSIS_VERSION, buildBeatGrid, trackAnalysisStoreKey, validateTrackAnalysis,
} from '../shared/trackAnalysis';
import {
  analyzeMusic, analyzeSamplesSync, readStoredAnalysis, resetAnalysisCacheForTests, toMonoChunked, writeStoredAnalysis,
} from '../src/utils/audioAnalyzer';
import { runToEnd, throttleAnalysis, waitUntilAnalysisAllowed } from '../src/utils/analysisThrottle';
import { applyServerStore, resetStorageForTests, setStudioStoreTransport, storageGet } from '../src/utils/storage';

const URL_A = 'https://media.example/lib/kick-loop.wav';

function clickTrack(sr: number, sec: number, bpm: number): Float32Array {
  const ch = new Float32Array(Math.floor(sr * sec));
  const period = Math.floor((60 / bpm) * sr);
  for (let i = 0; i < ch.length; i += period) for (let k = 0; k < 400 && i + k < ch.length; k++) ch[i + k] = Math.sin(k * 0.3) * (1 - k / 400);
  return ch;
}

function record(): Record<string, unknown> {
  return {
    version: TRACK_ANALYSIS_VERSION, url: URL_A, bpm: 120, beats: buildBeatGrid(120, 0.1, 8),
    key: 'Am', camelot: '8A', energy: 0.5, danceability: 0.4, loudness: -12, duration: 8, flux: 0.02,
    peaks: [0, 12, 255, 40],
  };
}

afterEach(() => { setStudioStoreTransport(null); resetStorageForTests(); resetAnalysisCacheForTests(); vi.unstubAllGlobals(); });

describe('G5 gespeicherte Analyse – Server-Prüfung', () => {
  it('nimmt gültige Analyse an und liefert sie allen Lesern gleich', () => {
    const s = new AuthoritativeSession();
    const key = trackAnalysisStoreKey(URL_A);
    expect(s.storeSet(key, JSON.stringify(record()), 'u1')).toEqual({ ok: true });
    expect(JSON.parse(s.storeAll()[key])).toEqual(record());
  });

  it('weist ungültige, fremd verschlüsselte und zu große Einträge ab', () => {
    const s = new AuthoritativeSession();
    const key = trackAnalysisStoreKey(URL_A);
    expect(s.storeSet(key, JSON.stringify({ ...record(), bpm: 'schnell' }), 'u1')).toEqual({ ok: false, reason: 'invalid' });
    expect(s.storeSet(key, JSON.stringify({ ...record(), camelot: '13C' }), 'u1')).toEqual({ ok: false, reason: 'invalid' });
    expect(s.storeSet(key, JSON.stringify({ ...record(), beats: [2, 1] }), 'u1')).toEqual({ ok: false, reason: 'invalid' });
    expect(s.storeSet(key, JSON.stringify({ ...record(), extra: 1 }), 'u1')).toEqual({ ok: false, reason: 'invalid' });
    expect(s.storeSet(trackAnalysisStoreKey('https://other/x.wav'), JSON.stringify(record()), 'u1')).toEqual({ ok: false, reason: 'invalid' });
    expect(s.storeSet(key, JSON.stringify({ ...record(), url: URL_A + 'x'.repeat(100_000) }), 'u1')).toEqual({ ok: false, reason: 'too-large' });
    expect(s.storeAll()[key]).toBeUndefined();
    // So schickt es der Browser: Text noch einmal als JSON verpackt (studioStoreSync).
    expect(s.storeSet(key, JSON.stringify(JSON.stringify(record())), 'u1')).toEqual({ ok: true });
  });
});

describe('G5 gespeicherte Analyse – Clients', () => {
  it('zwei Clients sehen über den Studio-Speicher identische Werte; keine Neuberechnung', async () => {
    const sent: Array<[string, string]> = [];
    setStudioStoreTransport({ set: (k, v) => sent.push([k, v]), remove: () => {} });
    const sr = 8000;
    const a = analyzeSamplesSync(clickTrack(sr, 8, 120), sr, 8);
    expect(a.beats!.length).toBeGreaterThanOrEqual(8);
    expect(a.beats![1] - a.beats![0]).toBeCloseTo(60 / a.bpm, 2);
    expect(a.peaks!.length).toBe(512);
    expect(writeStoredAnalysis(URL_A, a)).toBe(true);
    expect(sent).toHaveLength(1);
    const server = new AuthoritativeSession();
    expect(server.storeSet(sent[0][0], sent[0][1], 'u1')).toEqual({ ok: true });

    // Zweiter Client: frischer Speicher, Vorladen vom Server.
    resetStorageForTests(); resetAnalysisCacheForTests();
    applyServerStore(server.storeAll());
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const b = await analyzeMusic(URL_A);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(b).toEqual(readStoredAnalysis(URL_A));
    expect(b!.bpm).toBe(a.bpm);
    expect(b!.camelot).toBe(a.camelot);
    expect(b!.beats).toEqual(a.beats);
    expect(b!.peaks).toEqual(a.peaks);
  });

  it('veraltete Version gilt als fehlend', () => {
    applyServerStore({ [trackAnalysisStoreKey(URL_A)]: JSON.stringify({ ...record(), version: TRACK_ANALYSIS_VERSION + 1 }) });
    expect(readStoredAnalysis(URL_A)).toBeNull();
    applyServerStore({ [trackAnalysisStoreKey(URL_A)]: JSON.stringify(record()) });
    expect(readStoredAnalysis(URL_A)?.bpm).toBe(120);
    expect(validateTrackAnalysis(record())).not.toBeNull();
    expect(storageGet(trackAnalysisStoreKey(URL_A))).not.toBeNull();
  });
});

describe('G6 Mono-Mischung in Stücken', () => {
  const buf = (len: number) => {
    const l = new Float32Array(len).map((_, i) => Math.sin(i / 7));
    const r = new Float32Array(len).map((_, i) => Math.cos(i / 5));
    return { sampleRate: 48000, duration: len / 48000, numberOfChannels: 2, getChannelData: (c: number) => (c ? r : l) };
  };

  it('liefert dasselbe Ergebnis wie ungedrosselt und gibt zwischendurch frei', async () => {
    const b = buf(300_000);
    const ref = runToEnd(toMonoChunked(b));
    const chunks: number[] = [];
    const out = await throttleAnalysis(toMonoChunked(b), { wait: async () => {}, isBlocked: () => false, onChunk: (i) => chunks.push(i) });
    expect(Array.from(out.ch)).toEqual(Array.from(ref.ch));
    expect(out.ch[10]).toBeCloseTo((Math.sin(10 / 7) + Math.cos(10 / 5)) / 2, 6);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
  });

  it('wartet vor dem Dekodieren, solange Aufnahme/Wiedergabe läuft', async () => {
    let n = 0;
    await waitUntilAnalysisAllowed({ wait: async () => {}, isBlocked: () => n++ < 3 });
    expect(n).toBe(4);
  });
});
