// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { isSongLyrics } from '../shared/songText';
import { cleanLyrics, writeSongWords } from '../server/songLyrics';
import { exchangeHostMemory, type HostRow, type HostStore } from '../server/fleetHostMemory';
import { buildYue2RoleInput } from '../server/routes/voiceRoutes';
import { deriveAiRoleState } from '../src/core/ai/aiRoleStatus';

const LYRICS = '[Verse]\nEins\nZwei\n\n[Chorus]\nDrei\nVier';

describe('songMONK: Text oder Anweisungen', () => {
  it('unterscheidet fertigen Text von einer Anweisung', () => {
    expect(isSongLyrics('[Verse]\nHallo')).toBe(true);
    expect(isSongLyrics('a\nb\nc\nd')).toBe(true);
    expect(isSongLyrics('deutscher Text über eine Zugfahrt,\nmit Refrain')).toBe(false);
    expect(isSongLyrics('')).toBe(false);
    expect(cleanLyrics('a\r\nb\u0000\n\n\n\nc')).toBe('a\nb \n\nc');
  });

  it('gibt Wünsche an das Sprachmodell weiter und nimmt nur brauchbare Texte an', async () => {
    const complete = vi.fn(async () => ({ text: JSON.stringify({ style: 'bluegrass, banjo', lyrics: LYRICS }), provider: 'vast-local' }));
    const ask = { description: 'schneller Bluegrass', instructions: 'über eine Zugfahrt', style: '', bpm: 155, seconds: 120 };
    const signal = new AbortController().signal;
    expect(await writeSongWords(ask, signal, complete as never)).toEqual({ style: 'bluegrass, banjo', lyrics: LYRICS });
    const [[request]] = complete.mock.calls as unknown as [[{ prompt: string }]];
    expect(request.prompt).toMatch(/über eine Zugfahrt/);
    expect(request.prompt).toMatch(/\[solo\]/);
    for (const text of ['kein JSON', '{"style":"x","lyrics":"nur eine Zeile"}', JSON.stringify({ style: '', lyrics: LYRICS })]) {
      expect(await writeSongWords(ask, signal, (async () => ({ text })) as never)).toBeNull();
    }
  });

  it('trennt Stil und Text für die Song-Karte', () => {
    const input = buildYue2RoleInput({ clean: 'egal', styleClean: 'egal', bpmClean: 155, duration: 150, words: { style: 'bluegrass', lyrics: LYRICS } });
    expect(input).toMatchObject({ style: 'bluegrass, 155 bpm', lyrics: LYRICS, maxSemanticTokens: 4000 });
  });
});

describe('Rechnerliste der KI-Karten', () => {
  const DAY = 24 * 3600;
  const now = 100 * DAY;
  const row = (machineId: number, at: number, extra = {}): HostRow => ({ machineId, at, reason: 'langsam', role: 'music', ...extra });
  const store = (rows: unknown): HostStore & { save: ReturnType<typeof vi.fn> } => ({ load: async () => rows, save: vi.fn(async () => undefined) });

  it('vereint beide Listen, behält den neuesten Eintrag und lässt Abgelaufenes fallen', async () => {
    const kept = store([row(1, now - 20 * DAY, { ttl: 30 * DAY }), row(2, now - 8 * DAY), row(3, now - 50)]);
    const result = await exchangeHostMemory(JSON.stringify([row(3, now - 5), row(4, now - 1)]), kept, now);
    expect(result.ok && result.rows.map((r) => [r.machineId, r.at])).toEqual([[4, now - 1], [3, now - 5], [1, now - 20 * DAY]]);
    expect(kept.save).toHaveBeenCalledTimes(1);
    const same = store(result.ok ? result.rows : []);
    await exchangeHostMemory('[]', same, now);
    expect(same.save).not.toHaveBeenCalled();
  });

  it('überschreibt nie eine Liste, die es nicht lesen kann', async () => {
    const broken = store({ kaputt: true });
    expect(await exchangeHostMemory('[]', broken, now)).toMatchObject({ ok: false, status: 503 });
    expect(broken.save).not.toHaveBeenCalled();
    expect(await exchangeHostMemory('[{"machineId":"x"}]', store([]), now)).toMatchObject({ ok: false, status: 422 });
  });
});

it('Karten, die beim Start noch laden, heißen „lädt noch“ statt „fehlgeschlagen“', () => {
  const pods = [{ pod: 'music', state: 'failed', error: 'Pod-Adresse fehlt' }];
  const status = { aiMode: 'on-no-visuals', podStartTriggers: { mode: 'pods', pods } };
  expect(deriveAiRoleState({ ...status, power: { phase: 'starting' } }, 'music')).toMatchObject({ state: 'off', label: 'lädt noch' });
  expect(deriveAiRoleState({ ...status, power: { phase: 'running' } }, 'music').reason).toMatch(/fehlgeschlagen/);
});
