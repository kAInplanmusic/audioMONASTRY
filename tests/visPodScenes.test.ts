/** Szenenliste für den vis-Pod: Auswahl aus der eigenen Bank, Lese-URLs, und was der Pod daraus macht. */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pickPodClips, podScenes } from '../server/visPodScenes';
import { BANK_R2_SOURCES } from '../src/visuals/visualBank';

const SECRET = 'e'.repeat(64);
const env = {
  CFS3_ACCESS_KEY: 'a'.repeat(32), CFS3_SECRET_KEY: SECRET, CFS3_ENDPOINT: 'https://konto.r2.cloudflarestorage.com', CFS3_BUCKET: 'bank',
  STUDIO_ACCESS_TOKEN: 'studio-token-xyz', AI_POD_TOKEN: 'pod-token-xyz',
};
const seeded = (seed: number) => () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

describe('Szenenliste für den vis-Pod', () => {
  it('mischt die Energiestufen reihum, ohne Wiederholung und mit wechselnder Stimmung', () => {
    for (let seed = 1; seed < 40; seed += 1) {
      const clips = pickPodClips(seeded(seed));
      expect(clips.map((c) => c.energy)).toEqual(['ruhig', 'mittel', 'hart', 'ruhig', 'mittel', 'hart', 'ruhig', 'mittel', 'hart']);
      expect(new Set(clips.map((c) => c.id)).size).toBe(9);
      expect(new Set(clips.map((c) => c.mood)).size).toBeGreaterThan(1);
    }
    expect(pickPodClips(seeded(1)).map((c) => c.id)).not.toEqual(pickPodClips(seeded(2)).map((c) => c.id));
    expect(pickPodClips(() => 1)).toHaveLength(9);
  });

  it('gibt nur kurzlebige Lese-URLs auf Bank-Objekte heraus, keine Schlüssel oder Tokens', () => {
    const scenes = podScenes(env, seeded(3));
    expect(scenes).toHaveLength(9);
    for (const s of scenes) {
      const url = new URL(s.src);
      expect(url.origin).toBe('https://konto.r2.cloudflarestorage.com');
      expect(url.pathname).toBe(`/bank/${BANK_R2_SOURCES[s.id]}`);
      expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(900);
    }
    const text = JSON.stringify(scenes);
    for (const secret of [SECRET, env.STUDIO_ACCESS_TOKEN, env.AI_POD_TOKEN]) expect(text).not.toContain(secret);
  });

  it('ohne Speicher oder ohne https keine Liste (der Pod zeigt dann das generative Feld)', () => {
    expect(podScenes({})).toEqual([]);
    expect(podScenes({ ...env, CFS3_ENDPOINT: 'http://127.0.0.1:9000' })).toEqual([]);
  });

  it('der unveränderte Pod nimmt Liste und Regie-Look an', () => {
    const code = [
      'import json,sys', 'import visual_renderer as vr', 'raw=json.load(sys.stdin)',
      'cfg=vr.validate_config({"scenes":raw["scenes"]})',
      'print(json.dumps({"scenes":cfg["scenes"],"look":vr.validate_look(raw["look"])}))',
    ].join('\n');
    const scenes = podScenes(env, seeded(5));
    const look = { presetId: 'psy', show: { minDwellS: 8, fadeS: 1, maxSceneS: 8, quantize: 'bar' } };
    const run = spawnSync('python3', ['-c', code], {
      cwd: path.resolve(__dirname, '../services/audiomonastry-ai-runtime'), input: JSON.stringify({ scenes, look }), encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    expect(run.stderr).toBe('');
    expect(scenes).toHaveLength(9);
    const out = JSON.parse(run.stdout) as { scenes: unknown[]; look: unknown };
    expect(out.scenes).toEqual(scenes.map((s) => ({ ...s, prompt: '' })));
    expect(out.look).toEqual(look);
  });
});
