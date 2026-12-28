// @vitest-environment node
/**
 * TODO 4.1: eine im Leerlauf gestoppte Abruf-Rolle muss der nächste Auftrag wieder wecken.
 * Nur gemocktes fetch: der Lifecycle-Worker (einziger Halter des Vast-Schlüssels) ist hier das
 * Umschalten von `up`, sobald die App den Weckwunsch meldet.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tiering = vi.hoisted(() => ({ onDemand: true }));
vi.mock('../deploy/gpu/pod-fleet.json', async (original) => {
  const fleet = structuredClone((await original<{ default: { pods: Array<{ role: string; tiering: unknown }> } }>()).default);
  fleet.pods.find((p) => p.role === 'studio')!.tiering = { get startMode() { return tiering.onDemand ? 'on-demand' : 'always-on'; }, measuredReadySeconds: 40 };
  return { default: fleet };
});

import { __resetAiGate } from '../src/core/ai/aiGate';
import { deriveAiRoleState, type FleetStatusSnapshot } from '../src/core/ai/aiRoleStatus';
import { __resetPodHealth, isPodInRotation, podHealthStatus, runPodHealthTick, runPodRecoveryTick } from '../src/core/ai/orchestrator/podHealthMonitor';
import { __resetPodQueues } from '../src/core/ai/orchestrator/podJobQueue';
import { POD_ROLE_IDS } from '../src/core/ai/orchestrator/podRouting';
import { __resetPodStartTriggers, adoptRunningPods, markPodActivity, podStandbyExpected, podStartTriggerStatus } from '../src/core/ai/orchestrator/podStartTriggers';
import { VastProvider } from '../src/core/ai/orchestrator/vastProvider';

let up = true;
const requests: string[] = [];
const replacements: string[] = [];
const status = (): FleetStatusSnapshot => ({ aiMode: 'on-with-visuals', podStartTriggers: podStartTriggerStatus(), podHealth: podHealthStatus() } as FleetStatusSnapshot);
const wakeWanted = () => (podStartTriggerStatus().pods as Array<{ pod: string; wakeWanted: boolean }>).find((p) => p.pod === 'studio')!.wakeWanted;
const tick = () => runPodHealthTick({ standbyExpected: podStandbyExpected, requestReplacement: (pod) => { replacements.push(pod); } });

beforeEach(async () => {
  up = true; tiering.onDemand = true; requests.length = 0; replacements.length = 0;
  vi.stubEnv('AI_GPU_PROVIDER', 'vast');
  vi.stubEnv('AI_FLEET_MODE', 'pods');
  vi.stubEnv('AI_POD_TOKEN', 'q'.repeat(40));
  vi.stubEnv('AI_MODE', 'on-with-visuals');
  vi.stubEnv('AI_POD_READY_POLL_MS', '10');
  vi.stubEnv('AI_POD_READY_TIMEOUT_MS', '3000');
  for (const r of POD_ROLE_IDS) vi.stubEnv(`VAST_POD_URL_${r.toUpperCase().replace(/-/g, '_')}`, '');
  vi.stubEnv('VAST_POD_URL_STUDIO', 'https://studio.example');
  vi.stubEnv('VAST_POD_EUR_PER_HOUR_STUDIO', '0.5');
  __resetAiGate(); __resetPodStartTriggers(); __resetPodQueues(); __resetPodHealth();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    requests.push(new URL(url).pathname);
    if (!up) throw new TypeError('fetch failed');
    if (url.endsWith('/models')) return new Response(JSON.stringify({ models: [{ id: 'm', loaded: true }] }));
    if (url.endsWith('/ready')) return new Response('{}');
    return new Response(JSON.stringify({ id: 'j', status: 'COMPLETED', output: { status: 'success', result: 1 } }));
  }));
  await adoptRunningPods();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); __resetPodStartTriggers(); __resetPodQueues(); __resetPodHealth(); __resetAiGate(); });

/** Worker hat die Rolle nach 15 min Leerlauf gestoppt, der Health-Check sieht sie zweimal nicht. */
async function stopIdleRole(): Promise<void> {
  markPodActivity('studio', Date.now() - 16 * 60_000);
  up = false;
  await tick(); await tick();
  expect(isPodInRotation('studio')).toBe(false);
}

describe('Abruf-Rolle nach dem Leerlauf-Stopp', () => {
  it('gilt als Standby: kein Ersatz, kein Alarm, die Funktion bleibt bedienbar', async () => {
    await stopIdleRole();
    expect(replacements).toEqual([]);
    expect(deriveAiRoleState(status(), 'studio').state).toBe('standby');
    expect(new VastProvider('voiceGen').availableFor('stem.separate', 'bs-roformer-sw-6stem')).toBe(true);
  });

  it('der nächste Auftrag setzt den Weckwunsch und läuft nach dem Fortsetzen durch', async () => {
    await stopIdleRole();
    const job = new VastProvider('voiceGen').run('stem.separate', 'bs-roformer-sw-6stem', {});
    await vi.waitFor(() => expect(wakeWanted()).toBe(true));
    await tick();
    expect(replacements).toEqual([]); // sie startet gerade
    up = true; // Worker: gpu-pods.py resume --role studio
    await expect(job).resolves.toMatchObject({ status: 'success' });
    expect(await runPodRecoveryTick()).toEqual(['studio']);
    expect(wakeWanted()).toBe(false);
  });

  it('kommt sie nicht zurück, wird danach Ersatz angefordert', async () => {
    vi.stubEnv('AI_POD_READY_TIMEOUT_MS', '30');
    await stopIdleRole();
    await expect(new VastProvider('voiceGen').run('stem.separate', 'bs-roformer-sw-6stem', {})).rejects.toBeTruthy();
    await tick();
    expect(replacements).toEqual(['studio']);
  });

  it('Dauerbetrieb (heutiger Stand) bleibt unverändert: Ausfall sperrt die Rolle und fordert Ersatz an', async () => {
    tiering.onDemand = false;
    await stopIdleRole();
    expect(replacements).toEqual(['studio']);
    expect(deriveAiRoleState(status(), 'studio').state).toBe('outOfRotation');
    expect(new VastProvider('voiceGen').availableFor('stem.separate', 'bs-roformer-sw-6stem')).toBe(false);
    await expect(new VastProvider('voiceGen').run('stem.separate', 'bs-roformer-sw-6stem', {})).rejects.toMatchObject({ code: 'POD_OUT_OF_ROTATION' });
  });
});
