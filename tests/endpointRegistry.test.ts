import { beforeEach as beforeCompatibilityProvider, afterEach as afterCompatibilityProvider } from 'vitest';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  DISABLED_AI_TASKS,
  GPU_ROLE_POD_AI_ROLES,
  GPU_ROLES,
  GPU_ROLE_LIST,
  LONG_RUNNING_TASKS,
  requireRoleForTask,
  roleForTask,
  resolveGpuRoles,
} from '../src/core/ai/orchestrator/endpointRegistry';
import type { AiTask } from '../src/core/ai/orchestrator/types';

// Explicit compatibility fixture: production now defaults to Vast.
beforeCompatibilityProvider(() => { process.env.AI_GPU_PROVIDER = 'vast'; });
afterCompatibilityProvider(() => { delete process.env.AI_GPU_PROVIDER; });

//: Muss exakt der `AiTask`-Union in `types.ts` entsprechen – die Registry muss
//: jeden Task genau einmal abdecken (disjunkte Task-Mengen).
const ALL_TASKS: AiTask[] = [
  'llm', 'tts', 'sing', 'song', 'stem.separate', 'audio.classify', 'audio.transcribe',
  'audio.embed', 'audio.analyze', 'audio.diarize', 'audio.understand', 'audio.generate',
  'multimodal', 'nlu', 'gui.execute', 'audio.master', 'audio.upsample',
  // 8-Instanzen-Architektur: Visuals + Orchestrator sind eigene Task-Klassen.
  'image.generate', 'video.generate', 'video.abstract', 'agent.orchestrate',
];

const ENDPOINT_ENV_KEYS = [
  'VAST_ENDPOINT_ID',
  'VAST_ENDPOINT_ID_BRAIN',
  'VAST_ENDPOINT_ID_EARS',
  'VAST_ENDPOINT_ID_VOICE',
  'VAST_ENDPOINT_ID_MUSIC',
  'VAST_ENDPOINT_ID_IMAGE',
  'VAST_ENDPOINT_ID_VIDEO_REAL',
  'VAST_ENDPOINT_ID_VIDEO_ABSTRACT',
  'VAST_ENDPOINT_ID_ORCHESTRATOR',
  'VAST_ENDPOINT_ID',
  'VAST_ENDPOINT_ID_BRAIN',
  'VAST_ENDPOINT_ID_EARS',
  'VAST_ENDPOINT_ID_VOICE',
  'VAST_ENDPOINT_ID_MUSIC',
  'VAST_ENDPOINT_ID_IMAGE',
  'VAST_ENDPOINT_ID_VIDEO_REAL',
  'VAST_ENDPOINT_ID_VIDEO_ABSTRACT',
  'VAST_ENDPOINT_ID_ORCHESTRATOR',
] as const;

type EndpointEnvKey = (typeof ENDPOINT_ENV_KEYS)[number];

/** Setzt Endpoint-Env für einen Test und stellt sie danach exakt wieder her. */
function withEndpointEnv(values: Partial<Record<EndpointEnvKey, string>>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENDPOINT_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  try {
    fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('GPU-Rollen-Registry', () => {
  it('deckt jeden bekannten Task genau einmal ab (disjunkte Task-Mengen)', () => {
    const seen = new Map<AiTask, string>();
    for (const role of GPU_ROLE_LIST) {
      for (const task of role.tasks) {
        expect(seen.has(task), `Task ${task} doppelt: ${seen.get(task)} und ${role.role}`).toBe(false);
        seen.set(task, role.role);
      }
    }
    // nlu/multimodal haben keinen Runtime-Handler und sind aus der Freigabe genommen.
    const enabled = ALL_TASKS.filter((task) => !(task in DISABLED_AI_TASKS));
    expect([...seen.keys()].sort()).toEqual([...enabled].sort());
    expect(Object.keys(DISABLED_AI_TASKS).sort()).toEqual(['multimodal', 'nlu']);
  });

  it('ordnet die Tasks den richtigen Rollen zu', () => {
    expect(roleForTask('llm')).toBe('brain');
    expect(roleForTask('nlu')).toBeNull();
    expect(roleForTask('multimodal')).toBeNull();
    expect(roleForTask('audio.transcribe')).toBe('ears');
    expect(roleForTask('audio.understand')).toBe('ears');
    expect(roleForTask('tts')).toBe('voiceGen');
    expect(roleForTask('stem.separate')).toBe('voiceGen');
    // 8-Instanzen-Architektur: `song`/`sing` gehören der Musik-Instanz (ACE-Step),
    // `image.generate`/`video.*`/`agent.orchestrate` haben eigene Rollen.
    expect(roleForTask('song')).toBe('music');
    expect(roleForTask('sing')).toBe('music');
    expect(roleForTask('image.generate')).toBe('imageHq');
    expect(roleForTask('video.generate')).toBe('videoReal');
    expect(roleForTask('video.abstract')).toBe('videoAbstract');
    expect(roleForTask('agent.orchestrate')).toBe('orchestrator');
  });

  it('weist jeder Rolle ein VRAM-Budget und eine gepinnte GPU zu', () => {
    for (const role of GPU_ROLE_LIST) {
      expect(role.vramBudgetGb).toBeGreaterThan(0);
      expect(role.gpuId).toMatch(/^NVIDIA /);
      expect(role.endpointIdEnv).toMatch(/^VAST_ENDPOINT_ID_/);
      // Rollen ohne Pod (entfernte Visual-Rollen) haben keine Vorladeliste.
      expect(role.preload.length > 0, role.role).toBe(GPU_ROLE_POD_AI_ROLES[role.role].length > 0);
    }
    // INFRA-RUNPOD-002: eine Wahrheit je Rolle, jetzt als GEPINNTE Karte statt
    // Pool-ID – Sprache, Musik und Bild auf NVIDIA A40 (48 GB), die Video-Rollen
    // auf RTX 4090 (24 GB), weil ihre Wan-Worker-Images auf CUDA 12.8/Ada
    // ausgelegt sind. Live so belegt (RunPod-API 2026-09-20) und im Deploy-Skript
    // verankert (der Deploy-Abgleich lag bis 9394a65 in test_runpod_deploy_defaults.py).
    const expectedVram: Record<string, number> = { 'NVIDIA GeForce RTX 4090': 24, 'NVIDIA A40': 48 };
    for (const role of GPU_ROLE_LIST) {
      expect(role.vramBudgetGb, role.role).toBe(expectedVram[role.gpuId]);
      expect(role.gpuCount, role.role).toBe(1);
    }
    for (const role of ['videoReal', 'videoAbstract'] as const) {
      expect(GPU_ROLES[role].gpuId, role).toBe('NVIDIA GeForce RTX 4090');
    }
    for (const role of ['brain', 'ears', 'voiceGen', 'music', 'imageHq', 'orchestrator'] as const) {
      expect(GPU_ROLES[role].gpuId, role).toBe('NVIDIA A40');
    }
  });

  it('markiert die langlaufenden Jobs (llm wegen Kaltstart-Ladezeit)', () => {
    expect([...LONG_RUNNING_TASKS].sort()).toEqual(
      ['audio.generate', 'llm', 'gui.execute', 'audio.master', 'audio.upsample', 'sing', 'song', 'stem.separate', 'image.generate', 'video.generate', 'video.abstract'].sort(),
    );
    expect(LONG_RUNNING_TASKS.has('llm')).toBe(true);
    expect(LONG_RUNNING_TASKS.has('audio.transcribe')).toBe(false);
  });

  it('wirft für Tasks ohne Rolle', () => {
    expect(() => requireRoleForTask('unbekannt' as AiTask)).toThrow(/kein GPU-Rollen-Endpoint/);
  });

  it('nimmt nlu/multimodal fail-closed mit verständlicher Meldung aus der Freigabe', () => {
    expect(() => requireRoleForTask('nlu')).toThrow(/'nlu' ist nicht freigegeben/);
    expect(() => requireRoleForTask('multimodal')).toThrow(/'multimodal' ist nicht freigegeben/);
  });

  it('leitet die Vorladelisten aus deploy/gpu/pod-fleet.json ab (eine Quelle)', () => {
    const fleet = JSON.parse(readFileSync('deploy/gpu/pod-fleet.json', 'utf8')) as { pods: { aiRole: string; models: string[] }[] };
    const models = (aiRole: string) => fleet.pods.find((p) => p.aiRole === aiRole)?.models ?? [];
    for (const role of GPU_ROLE_LIST) {
      const expected = [...new Set(GPU_ROLE_POD_AI_ROLES[role.role].flatMap(models))];
      expect(role.preload, role.role).toEqual(expected);
    }
    expect(GPU_ROLES.brain.preload).toEqual(['qwen38-27b-fp8', 'qwen3-4b']);
    expect(GPU_ROLES.brain.brainModel).toBe('qwen38-27b-fp8');
    expect(GPU_ROLES.brain.executorModel).toBe('qwen3-4b');
    expect(GPU_ROLES.ears.preload).toEqual(models('ears'));
    for (const role of GPU_ROLE_LIST) {
      for (const aiRole of GPU_ROLE_POD_AI_ROLES[role.role]) expect(models(aiRole).length, aiRole).toBeGreaterThan(0);
    }
  });

  it('fällt ohne Rollen-ID auf VAST_ENDPOINT_ID zurück (Legacy-Modus)', () => {
    withEndpointEnv({ VAST_ENDPOINT_ID: 'legacy-endpoint' }, () => {
      const roles = resolveGpuRoles();
      expect(roles).toHaveLength(GPU_ROLE_LIST.length);
      for (const role of roles) {
        expect(role.endpointId).toBe('legacy-endpoint');
        expect(role.usingLegacyEndpoint).toBe(true);
      }
    });
  });

  it('bevorzugt die rollenspezifische Endpoint-ID', () => {
    withEndpointEnv(
      { VAST_ENDPOINT_ID: 'legacy-endpoint', VAST_ENDPOINT_ID_BRAIN: 'brain-endpoint' },
      () => {
        const roles = resolveGpuRoles();
        const brain = roles.find((r) => r.role === 'brain');
        const ears = roles.find((r) => r.role === 'ears');
        expect(brain?.endpointId).toBe('brain-endpoint');
        expect(brain?.usingLegacyEndpoint).toBe(false);
        expect(ears?.endpointId).toBe('legacy-endpoint');
        expect(ears?.usingLegacyEndpoint).toBe(true);
      },
    );
  });
});
