/**
 * Miete 2026-12-26: Aufträge wurden abgewiesen, weil der Router den Standard-Pod der
 * GPU-Rolle prüfte statt den Pod, der den Auftrag ausführt. Ein ausgefallener Pod darf
 * nur seine eigenen Modelle sperren.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Geprüft wird die Unabhängigkeit bei AUSFALL, also mit dauerhaft laufenden Rollen. Abruf-Rollen (pausiert,
// der nächste Auftrag weckt sie) bleiben absichtlich Kandidat: tests/podOnDemandWake.test.ts.
vi.mock('../deploy/gpu/pod-fleet.json', async (original) => {
  const fleet = structuredClone((await original<{ default: { pods: Array<{ tiering: { startMode: string } }> } }>()).default);
  for (const pod of fleet.pods) pod.tiering.startMode = 'always-on';
  return { default: fleet };
});
import { __resetAiGate, setAiOperatingMode } from '../src/core/ai/aiGate';
import { LlmRouter } from '../src/core/ai/LlmRouter';
import { __resetPodHealth, runPodHealthTick } from '../src/core/ai/orchestrator/podHealthMonitor';
import { POD_ROLE_IDS, type PodRoleId } from '../src/core/ai/orchestrator/podRouting';
import { ProviderRouter } from '../src/core/ai/orchestrator/providerRouter';
import type { AiTask } from '../src/core/ai/orchestrator/types';

const url = (pod: string) => `https://${pod}.example`;

/** Nimmt alle Pods ausser `alive` über den echten Health-Check aus dem Router. */
async function onlyAlive(alive: PodRoleId): Promise<void> {
  const fetchImpl = vi.fn(async (input: unknown) => {
    if (!String(input).startsWith(`${url(alive)}/`)) throw new Error('down');
    return new Response(JSON.stringify({ models: [{ id: 'm', loaded: true }] }), { status: 200 });
  }) as unknown as typeof fetch;
  await runPodHealthTick({ fetchImpl });
  await runPodHealthTick({ fetchImpl });
}

beforeEach(() => {
  __resetAiGate();
  __resetPodHealth();
  vi.stubEnv('AI_FLEET_MODE', 'pods');
  vi.stubEnv('AI_GPU_PROVIDER', 'vast');
  vi.stubEnv('AI_POD_TOKEN', 'q'.repeat(40));
  for (const pod of POD_ROLE_IDS) vi.stubEnv(`VAST_POD_URL_${pod.toUpperCase().replace(/-/g, '_')}`, url(pod));
  setAiOperatingMode('on-with-visuals', { source: 'test' });
});

afterEach(() => {
  vi.unstubAllEnvs();
  __resetPodHealth();
  __resetAiGate();
});

describe('ein ausgefallener Pod sperrt nur seine eigenen Modelle', () => {
  const CASES: ReadonlyArray<[PodRoleId, AiTask, string]> = [
    ['studio', 'stem.separate', 'mel-roformer-bve'],
    ['studio', 'stem.separate', 'bs-roformer-sw-6stem'],
    ['studio', 'audio.master', 'sonicmaster'],
    ['voice', 'song', 'acestep-v15-xl-base'],
    ['voice', 'tts', 'qwen3-tts-17b'],
    ['song', 'song', 'yue2-3b'],
    ['music', 'song', 'acestep-v15-xl-turbo'],
    ['audio-brain', 'gui.execute', 'qwen3-4b'],
    ['ears', 'audio.analyze', 'beat-this'],
  ];

  it.each(CASES)('%s allein bedient %s mit %s', async (pod, task, model) => {
    await onlyAlive(pod);
    expect(new ProviderRouter().candidates(task, model).some((p) => p.id.startsWith('vast-'))).toBe(true);
  });

  it.each(CASES)('ohne %s gibt es für %s mit %s keinen Kandidaten', async (pod, task, model) => {
    await onlyAlive(POD_ROLE_IDS.find((other) => other !== pod)!);
    expect(new ProviderRouter().candidates(task, model)).toEqual([]);
  });

  it('DAW-Kommandos hängen an audio-brain, Text am brain', async () => {
    const daw = { prompt: 'x', complexity: 'simple', execution: 'daw-commands' } as const;
    const text = { prompt: 'x', complexity: 'simple' } as const;
    await onlyAlive('audio-brain');
    expect(new LlmRouter().rankProviders('simple', daw).map((p) => p.id)).toContain('vast-local');
    expect(new LlmRouter().rankProviders('simple', text)).toEqual([]);
    __resetPodHealth();
    await onlyAlive('brain');
    expect(new LlmRouter().rankProviders('simple', daw)).toEqual([]);
    expect(new LlmRouter().rankProviders('simple', text).map((p) => p.id)).toContain('vast-local');
  });
});
