import { beforeEach, describe, expect, it } from 'vitest';
import {
  applyServerMusic,
  getMusicCatalog,
  musicCatalogSource,
  resetMusicCatalogForTests,
  serverRowToTrack,
} from '../src/data/musicCatalog';
import { SORTED_MUSIC_LIBRARY } from '../src/data/musicLibrary';

describe('musicCatalog', () => {
  beforeEach(() => resetMusicCatalogForTests());

  it('nutzt ohne Serverantwort die feste Liste als Rückfall', () => {
    expect(getMusicCatalog()).toBe(SORTED_MUSIC_LIBRARY);
    expect(musicCatalogSource()).toBe('static');
  });

  it('ersetzt die feste Liste vollständig durch die Server-Bibliothek', () => {
    const changed = applyServerMusic([
      { id: '/music/b', name: 'Zeta', artist: 'Beta', url: '/api/media/r2/music/b.mp3', bpm: 128 },
      { id: '/music/a', name: '[Erdbeben', artist: 'Alex C feat. Yass', url: '/api/media/r2/music/a.mp3', bpm: 137 },
    ]);
    expect(changed).toBe(true);
    expect(musicCatalogSource()).toBe('server');
    const list = getMusicCatalog();
    expect(list.map((t) => t.url)).toEqual(['/api/media/r2/music/a.mp3', '/api/media/r2/music/b.mp3']);
    expect(list.every((t) => !t.url.startsWith('/music/'))).toBe(true);
    expect(list[0].name).toBe('Alex C feat. Yass - [Erdbeben');
    expect(list[0].bpm).toBe(137);
  });

  it('ignoriert leere oder adresslose Serverlisten', () => {
    expect(applyServerMusic([])).toBe(false);
    expect(applyServerMusic([{ id: 'x', name: 'x', artist: 'y', url: '', bpm: null }])).toBe(false);
    expect(musicCatalogSource()).toBe('static');
  });

  it('nennt den Interpreten nicht doppelt', () => {
    const t = serverRowToTrack({ id: '1', name: 'Len Faki - Death by House', artist: 'Len Faki', url: '/u', bpm: null });
    expect(t.name).toBe('Len Faki - Death by House');
    expect(t.bpm).toBeUndefined();
  });
});
