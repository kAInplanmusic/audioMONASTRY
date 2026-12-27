// @vitest-environment node
/** AM-20/21: jedes KI-Werkzeug endet bei einem Handler, dessen Modell auf dem zuständigen Pod liegt. */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDefaultMcpRuntime, McpRuntime } from '../src/core/ai/orchestrator/mcpRuntime';
import { DISABLED_AI_TASKS, GPU_ROLE_LIST, TASKS_WITHOUT_POD_HANDLER } from '../src/core/ai/orchestrator/endpointRegistry';
import { podRoleFor } from '../src/core/ai/orchestrator/podRouting';
import { VastProvider } from '../src/core/ai/orchestrator/vastProvider';
import type { AiTask } from '../src/core/ai/orchestrator/types';

const source = readFileSync('services/audiomonastry-ai-runtime/handlers.py', 'utf8');
const table = /^HANDLERS = \{([\s\S]*?)^\}/m.exec(source)?.[1] ?? '';
const handlers = new Set([...table.matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]));
/** Wie `_normalize_task` in handlers.py. */
const hasHandler = (task: string) => handlers.has(task.replace(/^audio\./, ''));

const fleet = JSON.parse(readFileSync('deploy/gpu/pod-fleet.json', 'utf8')) as {
  pods: { role: string; models: string[] }[]; visPod: { role: string; models: string[] };
};
const manifest = JSON.parse(readFileSync('services/audiomonastry-ai-runtime/model_manifest.json', 'utf8')) as { models: { id: string }[] };

beforeEach(() => { vi.stubEnv('AI_FLEET_MODE', 'pods'); vi.stubEnv('AI_GPU_PROVIDER', 'vast'); });
afterEach(() => vi.unstubAllEnvs());

describe('KI-Werkzeuge gegen die Runtime', () => {
  it('jedes Werkzeug mit Pod-Auftrag trifft Handler, Manifest-Modell und den Pod, der es geladen hat', async () => {
    const calls: { tool: string; task: AiTask; model: string; input: unknown }[] = [];
    let current = '';
    const runtime = createDefaultMcpRuntime({
      runTask: async (task, model, input) => { calls.push({ tool: current, task, model, input }); return {}; },
      getSessionState: () => ({}), searchSamples: () => [], getRuntimeStatus: () => ({}),
      loadModel: async () => {}, unloadModel: async () => {}, recordPluginCommand: () => {},
    });
    for (const tool of runtime.listTools().filter((t) => t.permission === 'EXECUTION' && t.category !== 'session')) {
      current = tool.name;
      await runtime.invoke(tool.name, { prompt: 'x', permission: 'EXECUTION' });
    }
    expect(calls.map((c) => c.tool)).toEqual(expect.arrayContaining(
      ['audio.embed', 'audio.analyze', 'audio.understand', 'audio.generate', 'music.generate', 'music.remix', 'music.drop']));
    for (const { tool, task, model, input } of calls) {
      expect(hasHandler(task), `${tool}: Handler für ${task}`).toBe(true);
      expect(manifest.models.some((m) => m.id === model), `${tool}: ${model} im Manifest`).toBe(true);
      const role = GPU_ROLE_LIST.find((r) => new VastProvider(r.role).canRun(task));
      expect(role, `${tool}: Rolle für ${task}`).toBeDefined();
      const pod = podRoleFor(role!.role, task, model, input);
      expect(fleet.pods.find((p) => p.role === pod)?.models, `${tool}: ${model} auf ${pod}`).toContain(model);
    }
  });

  it('kein Werkzeug überschreibt ein anderes', () => {
    const register = vi.spyOn(McpRuntime.prototype, 'register');
    try {
      createDefaultMcpRuntime({
        runTask: async () => ({}), getSessionState: () => ({}), searchSamples: () => [], getRuntimeStatus: () => ({}),
        loadModel: async () => {}, unloadModel: async () => {}, getFleetStatus: () => ({}), wakeFleet: async () => ({}),
      });
      const names = register.mock.calls.map(([spec]) => spec.name);
      expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
    } finally { register.mockRestore(); }
  });

  it('eine Aufgabe geht genau dann an einen Pod, wenn die Runtime sie kann', () => {
    expect(handlers.size).toBeGreaterThan(5);
    for (const task of new Set(GPU_ROLE_LIST.flatMap((r) => r.tasks))) {
      expect(TASKS_WITHOUT_POD_HANDLER.has(task), task).toBe(!hasHandler(task));
      expect(GPU_ROLE_LIST.some((r) => new VastProvider(r.role).canRun(task)), task).toBe(hasHandler(task));
    }
    for (const task of Object.keys(DISABLED_AI_TASKS)) expect(hasHandler(task), task).toBe(false);
  });

  it('die Flotte lädt genau die Modelle des Manifests', () => {
    const loaded = [...fleet.pods, fleet.visPod].flatMap((p) => p.models);
    expect([...new Set(loaded)].sort()).toEqual(manifest.models.map((m) => m.id).sort());
  });
});
