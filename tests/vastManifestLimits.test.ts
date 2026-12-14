/**
 * Vast-Flotte · Server-Grenzen aus model_manifest.json (2026-12-14)
 * - Jede serverseitig routbare Voice-/Song-Modell-ID steht im Manifest.
 * - YuE2: Dauer -> maxSemanticTokens (Manifest-Tokenrate, Obergrenze).
 * - SonicMaster: 240-s-Grenze vor dem Versand; Server wartet >= Handlerfrist.
 */
import { afterEach, describe, expect, it } from 'vitest';
import manifest from '../services/audiomonastry-ai-runtime/model_manifest.json';
import {
  MANIFEST_MODEL_IDS,
  manifestTimeoutMs,
  podTaskDeadlineMs,
  sonicmasterInputViolation,
  yue2MaxSemanticTokens,
} from '../src/core/ai/orchestrator/manifestLimits';
import {
  ROLE_TASK_MODEL,
  RUNTIME_MODEL_ALLOWLIST,
  allowedVoiceModels,
  buildYue2RoleInput,
  resolveVoiceRuntimeModel,
} from '../server/routes/voiceRoutes';

function wavBase64(seconds: number, sampleRate = 8000): string {
  const dataBytes = seconds * sampleRate * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(dataBytes, 40);
  return buf.toString('base64');
}

describe('serverseitig routbare Modelle', () => {
  afterEach(() => {
    delete process.env.VOICE_AI_MODEL_ALLOWLIST;
    delete process.env.VOICE_AI_RUNTIME_TTS_MODEL;
  });

  it('jede Allowlist-/Rollen-ID existiert in model_manifest.json', () => {
    const ids = new Set(manifest.models.map((m) => m.id));
    const routable = [
      ...Object.values(RUNTIME_MODEL_ALLOWLIST).flat(),
      ...Object.values(ROLE_TASK_MODEL).filter((m): m is string => Boolean(m)),
      ...(['tts', 'sing', 'song'] as const).flatMap((t) => allowedVoiceModels(t)),
    ];
    for (const id of routable) expect(ids.has(id), id).toBe(true);
    expect(MANIFEST_MODEL_IDS.size).toBe(ids.size);
  });

  it('Legacy-Modelle sind per Override und Env nicht routbar', () => {
    process.env.VOICE_AI_MODEL_ALLOWLIST = 'bark-small,musicgen-small,acestep-v15-xl-sft';
    process.env.VOICE_AI_RUNTIME_TTS_MODEL = 'qwen3-tts-06b';
    for (const legacy of ['bark-small', 'musicgen-small', 'acestep-v15-xl-sft', 'bark', 'musicgen-medium']) {
      expect(resolveVoiceRuntimeModel('song', legacy)).toBeNull();
      expect(resolveVoiceRuntimeModel('sing', legacy)).toBeNull();
    }
    expect(resolveVoiceRuntimeModel('tts')).toEqual({ model: 'qwen3-tts-17b', override: false });
  });
});

describe('YuE2 Dauer -> maxSemanticTokens', () => {
  it('nutzt die Manifest-Tokenrate und klemmt auf die Handlergrenzen', () => {
    const yue = manifest.models.find((m) => m.id === 'yue2-3b') as { semanticTokensPerSecond: number; maxSemanticTokens: number };
    expect(yue2MaxSemanticTokens(30)).toBe(30 * yue.semanticTokensPerSecond);
    expect(yue2MaxSemanticTokens(0.1)).toBe(32);
    expect(yue2MaxSemanticTokens(100_000)).toBe(yue.maxSemanticTokens);
    const input = buildYue2RoleInput({ clean: 'x', styleClean: 'pop', bpmClean: 0, duration: 20 });
    expect(input.maxSemanticTokens).toBe(20 * yue.semanticTokensPerSecond);
  });

  it('Server wartet mindestens die Manifest-Frist', () => {
    expect(podTaskDeadlineMs('yue2-3b', 600_000)).toBe(manifestTimeoutMs('yue2-3b'));
    expect(podTaskDeadlineMs('sonicmaster', 600_000)).toBe(960_000);
    expect(podTaskDeadlineMs('unbekannt', 600_000)).toBe(600_000);
  });
});

describe('SonicMaster-Eingangsgrenze', () => {
  it('lehnt WAV ueber maxDuration vor dem Versand ab', () => {
    const sonic = manifest.models.find((m) => m.id === 'sonicmaster');
    expect(sonic?.maxDuration).toBe(240);
    expect(sonicmasterInputViolation({ audio: wavBase64(241) })).toMatch(/höchstens 240 s/);
    expect(sonicmasterInputViolation({ audioBase64: wavBase64(240) })).toBeNull();
    expect(sonicmasterInputViolation({ prompt: 'x' })).toBeNull();
  });
});
