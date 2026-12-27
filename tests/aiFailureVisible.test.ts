// @vitest-environment jsdom
/**
 * Liefert eine eingeschaltete KI nicht (Pod weg, ausgelastet, Auftrag gescheitert), sieht der Nutzer den Fehler.
 * Vorher legte voiceMONK in diesem Fall still einen Sinuston als „Sprache" in die Session.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemorySessionMediaStore } from '../src/core/session/SessionMediaStore';
import { VoiceMonkService } from '../src/core/voice/VoiceMonkService';
import { friendlyAiError } from '../src/utils/friendlyAiError';

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })));

const phrase = { notes: [{ lyric: 'Ha', midi: 60 }], bpm: 120 };

describe('voiceMONK bei nicht liefernder KI', () => {
  it.each([
    [503, { code: 'POD_UNAVAILABLE' }, /nicht erreichbar/],
    [502, { code: 'UPSTREAM_FAILED' }, /antwortet nicht/],
    [429, { code: 'EXPENSIVE_RATE_LIMIT' }, /ausgelastet/],
  ])('HTTP %i: Fehler statt Ersatzton', async (status, body, text) => {
    answer(status, body);
    const store = new MemorySessionMediaStore();
    const service = new VoiceMonkService(store);
    for (const run of [() => service.speak('U', 'Hallo'), () => service.sing('U', phrase), () => service.generateSong('U', 'Techno')]) {
      const error = await run().then(() => null, (e: Error) => e);
      expect(friendlyAiError(error?.message ?? '')).toMatch(text);
    }
    expect(store.listByUser('U')).toHaveLength(0);
  });

  it('ohne eingerichtete oder bei ausgeschalteter KI bleibt der lokale Weg', async () => {
    answer(503, { code: 'AI_DISABLED' });
    const item = await new VoiceMonkService(new MemorySessionMediaStore()).sing('U', phrase);
    expect(item.provider).toBe('vocal-formant');
  });
});
