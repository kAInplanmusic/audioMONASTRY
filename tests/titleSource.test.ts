import { describe, expect, it, vi } from 'vitest';
import { TitleLoadError, decodeTitle, fetchTitleData, parseTitleUrl, splitLongTitle, titleErrorText } from '../src/core/audio/titleSource';
import { MusicBufferCache } from '../src/audio/musicBufferCache';
import { parseDropTarget } from '../src/components/mixer/deskDrag';

const sleep = async () => {};
const set = { id: 'x', name: 'Set', artist: 'A', url: '/m/set.mp3', duration: 3600 };

describe('Lange Titel', () => {
  it('ab 15 Minuten in Teile, kürzere und andere Formate bleiben ganz', () => {
    const parts = splitLongTitle(set);
    expect(parts).toHaveLength(6);
    expect(parts[1]).toMatchObject({ name: 'Set · Teil 2/6', url: '/m/set.mp3#teil=2/6', duration: 600 });
    expect(new Set(parts.map((p) => p.id)).size).toBe(6);
    expect(splitLongTitle({ ...set, duration: 700 })).toHaveLength(1);
    expect(splitLongTitle({ ...set, url: '/m/set.wav' })).toHaveLength(1);
    expect(parseTitleUrl('/m/set.mp3#teil=7/6').parts).toBe(1);
  });

  it('lädt nur den Bereich des Teils, lückenlos aneinander', async () => {
    const bytes = Uint8Array.from({ length: 1000 }, (_, i) => i % 256), ranges: string[] = [];
    const fetchImpl = vi.fn(async (_u: unknown, init?: RequestInit) => {
      const [, a, b] = /bytes=(\d+)-(\d+)/.exec(String((init?.headers as Record<string, string>).Range))!.map(Number);
      ranges.push(`${a}-${b}`);
      return new Response(bytes.slice(a, b + 1), { status: 206, headers: { 'content-range': `bytes ${a}-${b}/1000` } });
    }) as unknown as typeof fetch;
    const got: number[] = [];
    for (let k = 1; k <= 3; k += 1) got.push(...new Uint8Array(await fetchTitleData(`/m/set.mp3#teil=${k}/3`, { fetchImpl, sleep })));
    expect(got).toEqual([...bytes]);
    expect(ranges).toContain('333-665');
  });
});

describe('Ladefehler', () => {
  it('wiederholt Drosselung, meldet eine fehlende Datei sofort und verständlich', async () => {
    const busy = vi.fn().mockResolvedValueOnce(new Response('', { status: 503 })).mockRejectedValueOnce(new TypeError('netz')).mockResolvedValueOnce(new Response('ok'));
    expect((await fetchTitleData('/a.mp3', { fetchImpl: busy as never, sleep })).byteLength).toBe(2);
    const gone = vi.fn(async () => new Response('', { status: 404 }));
    await expect(fetchTitleData('/a.mp3', { fetchImpl: gone as never, sleep })).rejects.toThrow('fehlt auf dem Server');
    expect(gone).toHaveBeenCalledTimes(1);
    const bad = await decodeTitle(new ArrayBuffer(4), { decodeAudioData: async () => { throw new Error('x'); } } as never).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(TitleLoadError);
    expect(titleErrorText(bad)).toContain('nicht abspielen');
  });
});

it('Speicher: nicht mehr aufgelegte lange Titel werden frei, kurze Klänge bleiben', async () => {
  const cache = new MusicBufferCache<{ duration: number }>({ create: (url, ok) => ok({ duration: url.includes('kick') ? 1 : 300 }) });
  for (const u of ['a.mp3', 'b.mp3', 'kick.wav']) await cache.get(u);
  cache.keepOnly(new Set(['b.mp3', null]), (b) => b.duration > 60);
  expect(cache.size).toBe(2);
});

it('Ziehen: gültige Ziele', () => {
  expect(parseDropTarget('ch:7')).toEqual({ channel: 7 });
  expect(parseDropTarget('deck:R')).toEqual({ deck: 'R' });
  expect(parseDropTarget('ch:8')).toBeNull();
});
