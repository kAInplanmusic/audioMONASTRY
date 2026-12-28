/**
 * V4: Taktlage des laufenden Titels – Pult-Raster und `beat-this` (Rolle ears) kommen als
 * beatPhase/barPhase am Pod-Endpunkt `/visual/features` an.
 */
import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerVisPodRoutes } from '../server/routes/visPodRoutes';
import { createTrackBeats, loadLibraryTitle, parseTrackBeats, toMonoWav } from '../server/trackBeats';
import { sanitizeVisFeatures, VisPodBridge } from '../server/visPodBridge';
import { VisualFrameHub } from '../server/visualStream';
import { IDLE_AUDIO_FEATURES } from '../src/core/visual/types';
import { createTrackClock, gridPhases, heardPhases } from '../src/visuals/trackClock';
import { createVisPodClient } from '../src/visuals/visPodClient';

const HEARD = { analysis: 'beats', beats: [0.25, 0.75, 1.25, 1.75, 2.25, 2.75, 3.25, 3.75], downbeats: [0.75, 2.75], bpm: 120 };
const np = { artist: 'A', title: 'T', key: '8A', url: '/api/media/uploads/t.wav', deck: 'L' as const, bus: 'drums' };

function tone(seconds: number, rate = 8000): Buffer {
  const pcm = Buffer.alloc(seconds * rate * 2);
  for (let i = 0; i < seconds * rate; i += 1) pcm.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 220 * i) / rate)), i * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([head, pcm]);
}

afterEach(() => vi.unstubAllGlobals());

describe('Taktlage aus Raster und gehörten Schlägen', () => {
  it('Raster: Phase ab dem ersten Schlag, auch davor', () => {
    expect(gridPhases({ bpm: 120, firstBeatSec: 0.1 }, 0.35)).toEqual({ beatPhase: expect.closeTo(0.5, 6), barPhase: expect.closeTo(0.125, 6) });
    expect(gridPhases({ bpm: 120, firstBeatSec: 0.5 }, 0.25).beatPhase).toBeCloseTo(0.5, 6);
  });

  it('gehört: Takt-Eins aus den Downbeats, dahinter gleichmäßig weiter', () => {
    expect(heardPhases(HEARD, 1)).toEqual({ beatPhase: expect.closeTo(0.5, 6), barPhase: expect.closeTo(0.125, 6) });
    expect(heardPhases(HEARD, 10.75).barPhase).toBeCloseTo(0, 6);
    expect(heardPhases({ ...HEARD, downbeats: [] }, 0.75).barPhase).toBeCloseTo(0.25, 6);
  });

  it('kein laufendes Deck: null (Transport gilt), Tempo folgt dem Pitch', () => {
    let rate: number | null = null;
    const clock = createTrackClock({
      deck: () => (rate === null ? null : { position: 1, rate }), grid: () => ({ bpm: 120, firstBeatSec: 0 }),
      fetchImpl: vi.fn(async () => new Response('{"ok":false}')) as unknown as typeof fetch,
    });
    expect(clock.phases(np)).toBeNull();
    rate = 1.05;
    expect(clock.phases(np)?.bpm).toBeCloseTo(126, 6);
    expect(clock.phases(null)).toBeNull();
  });
});

describe('Titel hören (ears)', () => {
  it('schickt ein kleines Mono-WAV, je Titel ein Lauf, Ausfall wird nicht festgeschrieben', async () => {
    const seen: Buffer[] = [];
    let fail = true;
    const beats = createTrackBeats({
      available: () => true, loadTitle: async () => tone(2),
      analyze: async (b64) => { seen.push(Buffer.from(b64, 'base64')); if (fail) throw new Error('weg'); return { status: 'success', result: HEARD }; },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await beats('/x')).toEqual({ ok: false, reason: 'TRACK_BEATS_FAILED' });
    fail = false;
    const [a, b] = await Promise.all([beats('/x'), beats('/x')]);
    expect(a).toEqual({ ok: true, beats: HEARD.beats, downbeats: HEARD.downbeats, bpm: 120 });
    expect(b).toEqual(a);
    expect(seen).toHaveLength(2);
    expect(seen[1].readUInt32LE(24)).toBe(22050);
    expect(seen[1].length).toBeGreaterThan(2 * 22050 * 2 * 0.95);
  });

  it('hält nie zwei Titel zugleich im Speicher', async () => {
    let open = 0, most = 0;
    const beats = createTrackBeats({
      available: () => true,
      loadTitle: async () => { most = Math.max(most, ++open); return tone(1); },
      analyze: async () => { open--; return { status: 'success', result: HEARD }; },
    });
    expect((await Promise.all(['/a', '/b', '/c'].map(beats))).every((r) => r.ok)).toBe(true);
    expect(most).toBe(1);
  });

  it('ohne laufende Rolle kein Aufruf; fremde Adressen und Pfade werden nicht geladen', async () => {
    const analyze = vi.fn();
    expect(await createTrackBeats({ available: () => false, analyze })('/api/media/uploads/a.wav')).toEqual({ ok: false, reason: 'EARS_NOT_AVAILABLE' });
    expect(analyze).not.toHaveBeenCalled();
    const net = vi.fn();
    vi.stubGlobal('fetch', net);
    for (const url of ['https://example.com/a.mp3', '/api/media/r2/..%2Fgeheim', '/api/media/r2/weights/x.ckpt', '/etc/passwd', 'file:///etc/passwd']) {
      expect(await loadLibraryTitle(url), url).toBeNull();
    }
    expect(net).not.toHaveBeenCalled();
  });

  it('Unsinn aus dem Pod zählt nicht als Ergebnis', async () => {
    expect(parseTrackBeats({ analysis: 'beats', beats: [1], bpm: 120 }).ok).toBe(false);
    expect(parseTrackBeats({ analysis: 'beats', beats: HEARD.beats, bpm: null }).ok).toBe(false);
    await expect(toMonoWav(Buffer.from('kein audio'))).rejects.toThrow();
  });
});

describe('ganzer Weg bis /visual/features', () => {
  it('Deckposition → Route → beat-this → Pod bekommt beatPhase/barPhase/bpm', async () => {
    const features: Array<Record<string, unknown>> = [];
    const pod = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/visual/features')) features.push(JSON.parse(String(init?.body)));
      return url.endsWith('/visual/stream') ? new Response(new ReadableStream()) : new Response('{"running":true}');
    }) as unknown as typeof fetch;
    const bridge = new VisPodBridge({
      hub: new VisualFrameHub(), baseUrl: () => 'https://vis.example', token: () => 'p'.repeat(40), fetchImpl: pod,
      createTranscoder: () => ({ write: () => {}, stop: () => {} }),
    });
    const app = express();
    registerVisPodRoutes(app, {
      bridge, tokenFromRequest: () => 's', safeTokenEqual: (a, b) => a === b, studioAccessToken: 's', studioAuthOpen: false, mixerHolder: () => 'dj',
      trackBeats: createTrackBeats({ available: () => true, loadTitle: async () => tone(4), analyze: async () => ({ result: HEARD }) }),
    });
    const server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const as = (user: string) => ((path: string, init?: RequestInit) =>
      fetch(base + path, { ...init, headers: { ...(init?.headers as Record<string, string>), 'x-session-id': user } })) as unknown as typeof fetch;
    try {
      const foreign = await as('gast')('/api/visual/track-beats', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"url":"/x"}' });
      expect(foreign.status).toBe(403);
      const client = createVisPodClient({ fetchImpl: as('dj') });
      expect(await client.start({})).toBe(true);
      const clock = createTrackClock({ deck: () => ({ position: 2.75, rate: 1 }), grid: () => null, fetchImpl: as('dj') });
      expect(clock.phases(np)).toBeNull(); // noch kein Raster
      await vi.waitFor(() => expect(clock.phases(np)).not.toBeNull());
      client.pushFeatures(IDLE_AUDIO_FEATURES, clock.phases(np)!);
      await vi.waitFor(() => expect(features).toHaveLength(1));
      expect(features[0]).toMatchObject({ bpm: 120, beatPhase: 0, barPhase: 0 });
      expect(sanitizeVisFeatures(features[0])).toMatchObject({ barPhase: 0 });
    } finally {
      await bridge.stop();
      server.closeAllConnections();
      server.close();
    }
  });
});
