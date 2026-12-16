// @vitest-environment node
/** TODO 2.3: Health-Check der Pod-Rollen – nur gemocktes fetch, kein Vast-Aufruf, keine Miete. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetPodHealth,
  checkPodHealth,
  isPodInRotation,
  podHealthFailureThreshold,
  podHealthIntervalMs,
  runPodHealthTick,
} from '../src/core/ai/orchestrator/podHealthMonitor';
import type { PodRoleId } from '../src/core/ai/orchestrator/podRouting';

const TOKEN = 'p'.repeat(40);
type Pod = { ready: number; models: Array<{ id: string; loaded: boolean }> } | 'down';

function deps(state: Partial<Record<PodRoleId, Pod>>, extra: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push(url);
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    const pod = new URL(url).hostname.split('.')[0] as PodRoleId;
    const s = state[pod];
    if (!s || s === 'down') throw new TypeError('fetch failed');
    if (url.endsWith('/ready')) return new Response('{}', { status: s.ready });
    return new Response(JSON.stringify({ models: s.models }), { status: 200 });
  });
  return {
    calls,
    fetchImpl,
    d: {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      token: () => TOKEN,
      baseUrl: (pod: PodRoleId) => (pod in state ? `https://${pod}.pods.test` : ''),
      now: () => 1000,
      ...extra,
    },
  };
}

const healthy: Pod = { ready: 200, models: [{ id: 'm1', loaded: true }] };

beforeEach(() => { __resetPodHealth(); delete process.env.AI_POD_HEALTH_INTERVAL_S; delete process.env.AI_POD_HEALTH_FAILURES; });
afterEach(() => { __resetPodHealth(); });

describe('podHealthMonitor (TODO 2.3)', () => {
  it('Intervall: Standard 45 s, begrenzt auf 30–60 s', () => {
    expect(podHealthIntervalMs()).toBe(45_000);
    process.env.AI_POD_HEALTH_INTERVAL_S = '10';
    expect(podHealthIntervalMs()).toBe(30_000);
    process.env.AI_POD_HEALTH_INTERVAL_S = '300';
    expect(podHealthIntervalMs()).toBe(60_000);
    process.env.AI_POD_HEALTH_INTERVAL_S = '50';
    expect(podHealthIntervalMs()).toBe(50_000);
    expect(podHealthFailureThreshold()).toBe(2);
  });

  it('nimmt eine ausgefallene Rolle nach zwei Fehlschlägen aus dem Router und fordert einmal Ersatz an', async () => {
    const requestReplacement = vi.fn();
    const state: Partial<Record<PodRoleId, Pod>> = { brain: healthy, voice: 'down' };
    const { d } = deps(state, { requestReplacement });
    const first = await runPodHealthTick(d);
    expect(first.removed).toEqual([]);
    expect(isPodInRotation('voice')).toBe(true);
    const second = await runPodHealthTick(d);
    expect(second.removed).toEqual(['voice']);
    expect(isPodInRotation('voice')).toBe(false);
    expect(isPodInRotation('brain')).toBe(true);
    await runPodHealthTick(d);
    expect(requestReplacement).toHaveBeenCalledTimes(1);
    expect(requestReplacement.mock.calls[0][0]).toBe('voice');
    expect(JSON.stringify(requestReplacement.mock.calls)).not.toContain(TOKEN);
  });

  it('nimmt erst nach /ready UND /models wieder auf', async () => {
    const state: Partial<Record<PodRoleId, Pod>> = { voice: 'down' };
    const { d } = deps(state, { expectedModels: () => ['m1', 'm2'] });
    await runPodHealthTick(d); await runPodHealthTick(d);
    expect(isPodInRotation('voice')).toBe(false);
    state.voice = { ready: 200, models: [{ id: 'm1', loaded: true }, { id: 'm2', loaded: false }] };
    expect((await runPodHealthTick(d)).readmitted).toEqual([]);
    expect(isPodInRotation('voice')).toBe(false);
    state.voice = { ready: 503, models: [{ id: 'm1', loaded: true }, { id: 'm2', loaded: true }] };
    await runPodHealthTick(d);
    expect(isPodInRotation('voice')).toBe(false);
    state.voice = { ready: 200, models: [{ id: 'm1', loaded: true }, { id: 'm2', loaded: true }] };
    expect((await runPodHealthTick(d)).readmitted).toEqual(['voice']);
    expect(isPodInRotation('voice')).toBe(true);
  });

  it('Fehlermeldung enthält weder URL noch Token', async () => {
    const { d } = deps({ voice: 'down' });
    const result = await checkPodHealth('voice', d);
    expect(result.ok).toBe(false);
    expect(result.error).not.toMatch(/https|pods\.test|ppp/);
  });

  it('prüft nicht konfigurierte Rollen nicht', async () => {
    const { d, calls } = deps({ brain: healthy });
    const report = await runPodHealthTick(d);
    expect(report.checked).toEqual(['brain']);
    expect(calls.every((u) => u.startsWith('https://brain.'))).toBe(true);
  });
});
