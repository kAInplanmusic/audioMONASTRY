import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __resetAiGate, setAiOperatingMode } from '../src/core/ai/aiGate';
import {
  __resetPodRoleRouting, anyPodRoutedToSim, effectivePodRoute, podForTask, podRouteAllowsGpu,
  setPodRouteSetting, taskRoutedToSim,
} from '../src/core/ai/orchestrator/podRoleRouting';
import { VastProvider } from '../src/core/ai/orchestrator/vastProvider';
import { ProviderRouter } from '../src/core/ai/orchestrator/providerRouter';

beforeEach(() => { process.env.AI_GPU_PROVIDER = 'vast'; __resetAiGate(); __resetPodRoleRouting(); });
afterEach(() => { delete process.env.AI_GPU_PROVIDER; __resetAiGate(); __resetPodRoleRouting(); });

describe('TODO 3.6 Routing-Schalter je Rolle', () => {
  it('auto folgt dem globalen Modus (Rückfall)', () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    expect(effectivePodRoute('voice')).toBe('vast');
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    expect(effectivePodRoute('voice')).toBe('sim');
    setAiOperatingMode('off', { source: 'test' });
    expect(effectivePodRoute('voice')).toBe('off');
  });

  it('Rollenschalter engt ein, globales off gewinnt immer', () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    setPodRouteSetting('voice', 'off');
    setPodRouteSetting('music', 'sim');
    expect(effectivePodRoute('voice')).toBe('off');
    expect(effectivePodRoute('music')).toBe('sim');
    expect(effectivePodRoute('brain')).toBe('vast');
    expect(podRouteAllowsGpu('music')).toBe(false);
    expect(anyPodRoutedToSim()).toBe(true);
    setAiOperatingMode('off', { source: 'test' });
    expect(effectivePodRoute('music')).toBe('off');
    expect(anyPodRoutedToSim()).toBe(false);
  });

  it('vast kann nicht über den globalen Simulationsmodus hinaus erweitern', () => {
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    setPodRouteSetting('voice', 'vast');
    expect(effectivePodRoute('voice')).toBe('sim');
  });

  it('Tasks einer per Schalter simulierten Rolle gehen an den CPU-Fallback', () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    expect(podForTask('tts')).toBe('voice');
    setPodRouteSetting('voice', 'sim');
    expect(taskRoutedToSim('tts')).toBe(true);
    const ids = new ProviderRouter().candidates('tts').map((p) => p.id);
    expect(ids).toContain('pseudoGpu');
    expect(ids.some((id) => String(id).startsWith('vast'))).toBe(false);
  });

  it('VastProvider ist bei off/sim nicht verfügbar und weist mit klarem Code ab', async () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    setPodRouteSetting('voice', 'off');
    const provider = new VastProvider('voiceGen');
    expect(provider.available).toBe(false);
    await expect(provider.run('tts', 'qwen3-tts-17b', { text: 'x' })).rejects.toMatchObject({ code: 'ROLE_ROUTE_OFF' });
    setPodRouteSetting('voice', 'sim');
    await expect(provider.run('tts', 'qwen3-tts-17b', { text: 'x' })).rejects.toMatchObject({ code: 'ROLE_ROUTE_SIM' });
  });
});
