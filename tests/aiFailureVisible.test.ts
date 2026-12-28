// @vitest-environment jsdom
/**
 * Fehlt bei eingeschalteter KI der Pod, sieht der Nutzer den Fehler statt eines Ersatztons. Scheitert nur der
 * Auftrag, kommt der Ersatz mit fremder Kennung; die Bibliothek markiert ihn (`generatedAudioLibrary.test.tsx`).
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
  const runs = (service: VoiceMonkService) =>
    [() => service.speak('U', 'Hallo'), () => service.sing('U', phrase), () => service.generateSong('U', 'Techno')];

  it('Pod fehlt: Fehler statt Ersatzton', async () => {
    answer(503, { code: 'POD_UNAVAILABLE' });
    const store = new MemorySessionMediaStore();
    for (const run of runs(new VoiceMonkService(store))) {
      const error = await run().then(() => null, (e: Error) => e);
      expect(friendlyAiError(error?.message ?? '')).toMatch(/nicht erreichbar/);
    }
    expect(store.listByUser('U')).toHaveLength(0);
  });

  it.each([[502, 'UPSTREAM_FAILED'], [429, 'EXPENSIVE_RATE_LIMIT']])('HTTP %i: Ersatz trägt nie die Kennung der KI', async (status, code) => {
    answer(status, { code });
    const providers = [];
    for (const run of runs(new VoiceMonkService(new MemorySessionMediaStore()))) providers.push((await run()).provider);
    expect(providers).toEqual(['deterministic', 'vocal-formant', 'local-formant-song']);
  });

  it('ohne eingerichtete oder bei ausgeschalteter KI bleibt der lokale Weg', async () => {
    answer(503, { code: 'AI_DISABLED' });
    const item = await new VoiceMonkService(new MemorySessionMediaStore()).sing('U', phrase);
    expect(item.provider).toBe('vocal-formant');
  });
});
