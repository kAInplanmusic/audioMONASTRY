// @vitest-environment node
/** TODO 4.5: belegte Zeit, Kosten je Auftrag und VRAM je Rolle – ohne Netz, ohne GPU. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PodJobQueue } from '../src/core/ai/orchestrator/podJobQueue';
import { __resetPodHealth, runPodHealthTick, sampleHealthyPods } from '../src/core/ai/orchestrator/podHealthMonitor';
import type { PodRoleId } from '../src/core/ai/orchestrator/podRouting';
import { __resetPodUsage, podUsageMetricLines, podUsageStatus, samplePodVram, startPodJob } from '../src/core/ai/orchestrator/podUsage';

const PRICE = 'VAST_POD_EUR_PER_HOUR_AUDIO_BRAIN';
const role = (pod: PodRoleId, now?: number) => podUsageStatus(now).roles.find((r) => r.pod === pod)!;

beforeEach(() => { __resetPodUsage(); __resetPodHealth(); delete process.env[PRICE]; });
afterEach(() => { vi.useRealTimers(); __resetPodUsage(); __resetPodHealth(); delete process.env[PRICE]; });

describe('Kosten je Auftrag', () => {
  it('Laufzeit × gebuchter Preis; parallele Aufträge belegen die Rolle nur einmal', () => {
    process.env[PRICE] = '0.36';
    let t = 0;
    const now = () => t;
    const a = startPodJob('audio-brain', 'llm:a', now);
    t = 5_000; const b = startPodJob('audio-brain', 'llm:b', now);
    t = 10_000; a('ok');
    t = 20_000; b('failed');
    const { recentJobs } = podUsageStatus(60_000);
    expect(recentJobs.map((j) => [j.label, j.outcome, j.durationMs, j.costEur])).toEqual([
      ['llm:a', 'ok', 10_000, 0.001], ['llm:b', 'failed', 15_000, 0.0015],
    ]);
    // 20 s belegt, nicht 25 s; Leerlauf danach (60 s) kostet hier nichts.
    expect(role('audio-brain', 60_000)).toMatchObject({ running: 0, jobs: { ok: 1, failed: 1 }, busyMs: 20_000, busyCostEur: 0.002 });
  });

  it('ohne Preis unbekannt statt 0 oder Schätzung', () => {
    let t = 0;
    const done = startPodJob('audio-brain', 'llm:a', () => t);
    t = 10_000; done('ok');
    expect(podUsageStatus(t).recentJobs[0]).toMatchObject({ durationMs: 10_000, eurPerHour: null, costEur: null });
    expect(role('audio-brain', t)).toMatchObject({ busyMs: 10_000, busyCostEur: null, jobsWithoutPrice: 1 });
    const text = podUsageMetricLines(t).join('\n');
    expect(text).not.toContain('audiomonastry_ai_pod_busy_cost_eur_total');
    expect(text).toContain('audiomonastry_ai_pod_jobs_without_price_total{role="audio-brain"} 1');
    expect(text).toContain('audiomonastry_ai_pod_busy_seconds_total{role="audio-brain"} 10');
  });

  it('die echte Warteschlange bucht: Wartezeit zählt nicht, Fehlschlag wird als solcher gezählt', async () => {
    vi.useFakeTimers({ now: 0 });
    process.env[PRICE] = '3.6';
    const queue = new PodJobQueue('audio-brain', () => 1);
    const wait = (ms: number) => new Promise<string>((resolve) => { setTimeout(() => resolve('x'), ms); });
    const a = queue.run('default', 'llm:a', () => wait(1_000));
    const b = queue.run('default', 'llm:b', async () => { await wait(2_000); throw new Error('kaputt'); });
    const settled = Promise.allSettled([a, b]);
    await vi.advanceTimersByTimeAsync(3_000);
    await settled;
    expect(podUsageStatus().recentJobs.map((j) => [j.label, j.outcome, j.durationMs, j.costEur]))
      .toEqual([['llm:a', 'ok', 1_000, 0.001], ['llm:b', 'failed', 2_000, 0.002]]);
    expect(role('audio-brain')).toMatchObject({ busyMs: 3_000, busyCostEur: 0.003, running: 0 });
  });
});

describe('VRAM je Rolle', () => {
  const answer = (body: unknown, status = 200) => vi.fn(async (_url: string, init?: RequestInit) => (init?.method === 'POST'
    ? new Response('{}', { status: 202 }) : new Response(JSON.stringify(body), { status }))) as unknown as typeof fetch;

  it('liest Belegung und Spitze und startet das nächste Fenster', async () => {
    const f = answer({ gpu: { gpuVisible: true, usedMb: 21_000, totalMb: 24_000 }, load: { running: false, peakMb: 23_100, avgUtilizationPercent: 0 } });
    await samplePodVram('ears', 'https://pod', 't', f, () => 1_000);
    expect(role('ears').vram).toEqual({ usedMb: 21_000, totalMb: 24_000, peakMb: 23_100, gpuLoadPercent: 0, sampledAt: 1_000 });
    const calls = vi.mocked(f).mock.calls;
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1][1]?.body))).toMatchObject({ action: 'start', durationSeconds: 20 });
    expect(podUsageMetricLines().join('\n')).toContain('audiomonastry_ai_pod_vram_used_megabytes{role="ears"} 21000');
    expect(podUsageMetricLines().join('\n')).toContain('audiomonastry_ai_pod_gpu_load_percent{role="ears"} 0');
  });

  it('ältere Images ohne Auslastung: Wert unbekannt, laufendes Fenster behält den letzten', async () => {
    const gpu = { gpuVisible: true, usedMb: 1, totalMb: 2 };
    await samplePodVram('ears', 'https://pod', 't', answer({ gpu, load: { running: false, peakMb: 1 } }));
    expect(role('ears').vram?.gpuLoadPercent).toBeNull();
    expect(podUsageMetricLines().join('\n')).not.toContain('gpu_load_percent');
    await samplePodVram('ears', 'https://pod', 't', answer({ gpu, load: { running: false, peakMb: 1, avgUtilizationPercent: 62.5 } }));
    await samplePodVram('ears', 'https://pod', 't', answer({ gpu, load: { running: true, peakMb: 1, avgUtilizationPercent: 3 } }));
    expect(role('ears').vram?.gpuLoadPercent).toBe(62.5);
  });

  it('ohne GPU oder bei Fehlern kein Wert, nie eine erfundene 0', async () => {
    await samplePodVram('ears', 'https://pod', 't', answer({ gpu: { gpuVisible: false, usedMb: null, totalMb: null } }));
    await samplePodVram('ears', 'https://pod', 't', answer({}, 404));
    await samplePodVram('ears', 'https://pod', 't', vi.fn(async () => { throw new TypeError('weg'); }) as unknown as typeof fetch);
    expect(role('ears').vram).toBeNull();
    expect(podUsageMetricLines().join('\n')).not.toContain('vram');
  });

  it('fragt nur Rollen, die der Health-Check gerade als gesund gesehen hat', async () => {
    const asked: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('voice')) throw new TypeError('down');
      if (url.endsWith('/vram/report') && init?.method !== 'POST') asked.push(new URL(url).hostname);
      return new Response(JSON.stringify({ models: [{ id: 'm', loaded: true }], gpu: { gpuVisible: true, usedMb: 1, totalMb: 2 } }));
    }) as unknown as typeof fetch;
    const deps = {
      fetchImpl, token: () => 't'.repeat(40), now: () => 1,
      baseUrl: (pod: PodRoleId) => (['ears', 'voice'].includes(pod) ? `https://${pod}` : ''),
    };
    await sampleHealthyPods(await runPodHealthTick(deps), deps);
    expect(asked).toEqual(['ears']);
  });
});
