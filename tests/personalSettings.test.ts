// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanStudioName, studioNameFromCookies } from '../src/core/session/studioName';
import { personLabel, setSessionPeople } from '../src/core/session/sessionPeople';
import { isMemoryOnlyKey, readLegacyLocalStorage, resetStorageForTests, setStudioStoreTransport, storageGetJson, storageSetJson } from '../src/utils/storage';

const METRONOME = 'audiomonastry_metronome';
/** Seite neu laden, angemeldet als `name`. */
const login = (name: string) => {
  resetStorageForTests();
  document.cookie = `studio-name=${encodeURIComponent(name)}; path=/`;
};

describe('Name aus der Anmeldung', () => {
  it('räumt unsichtbare und zu lange Eingaben auf', () => {
    expect(cleanStudioName('  Jörg \u202e\n  B. ')).toBe('Jörg B.');
    expect([...cleanStudioName('🎧'.repeat(40))]).toHaveLength(24);
    expect(cleanStudioName(null)).toBe('');
    expect(studioNameFromCookies('studio=v1.x; studio-name=J%C3%B6rg')).toBe('Jörg');
    expect(studioNameFromCookies('studio-name=%E0%A4%A')).toBe('');
  });

  it('zeigt Namen, gleiche Namen mit Nummer, ohne Namen die Nummer', () => {
    setSessionPeople('a', ['b', 'c', 'd'], { a: 1, b: 2, c: 3, d: 4 }, { a: 'Patrick', b: 'Alex', c: 'alex' });
    expect(['a', 'b', 'c', 'd'].map((id) => personLabel(id))).toEqual(['du', 'Alex 2', 'alex 3', 'Nutzer 4']);
  });
});

describe('persönliche Einstellungen im Browser', () => {
  beforeEach(() => { localStorage.clear(); login('Patrick'); });

  it('kommen nach dem Neuladen zurück, getrennt je Name', () => {
    storageSetJson(METRONOME, { on: true, volume: 0.3 });
    login('Alex');
    expect(storageGetJson(METRONOME)).toBeNull();
    storageSetJson(METRONOME, { on: false, volume: 0.9 });
    login('patrick');
    expect(storageGetJson(METRONOME)).toEqual({ on: true, volume: 0.3 });
  });

  it('gehen nie an den Server, Studio-Daten nie in den Browser', () => {
    const sent: string[] = [];
    setStudioStoreTransport({ set: (k) => sent.push(k), remove: () => undefined });
    storageSetJson(METRONOME, { on: true });
    storageSetJson('audiomonastry_local_presets', [{ id: 1 }]);
    expect(sent).toEqual(['audiomonastry_local_presets']);
    expect(isMemoryOnlyKey(METRONOME)).toBe(true);
    expect(localStorage.length).toBe(1);
    expect(localStorage.getItem('audiomonastry_personal')).not.toContain('presets');
    // Die Übernahme alter Gerätedaten darf den Eintrag weder hochladen noch löschen.
    expect(readLegacyLocalStorage().entries).toEqual({});
  });

  it('beschädigter Speicher oder ungewöhnliche Namen stören nicht', () => {
    localStorage.setItem('audiomonastry_personal', '{kaputt');
    expect(storageGetJson(METRONOME)).toBeNull();
    login('__proto__');
    storageSetJson(METRONOME, { on: true });
    login('__proto__');
    expect(storageGetJson(METRONOME)).toEqual({ on: true });
    login('constructor');
    expect(storageGetJson(METRONOME)).toBeNull();
  });
});
