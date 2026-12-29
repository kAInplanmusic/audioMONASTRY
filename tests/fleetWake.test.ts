// @vitest-environment node
import { setVisualsSource } from '../src/core/ai/aiGate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetFleetWakeState, fleetStatus, sessionWakeRoles, sleepFleet, wakeFleet } from '../src/core/ai/orchestrator/fleetWake';
import { __resetAiGate, setAiOperatingMode } from '../src/core/ai/aiGate';
import { resetBudgetLimits, setBudgetLimits } from '../src/config/aiInfrastructure';
import { POD_ROLE_IDS } from '../src/core/ai/orchestrator/podRouting';
import { ensurePodForJob, noteStudioPresence, onSessionStartPods } from '../src/core/ai/orchestrator/podStartTriggers';
import { setFleetAutostopHooks } from '../src/core/ai/orchestrator/fleetAutostop';

const existingRoles = ['brain', 'ears', 'voiceGen', 'music', 'orchestrator'];
const calls: Array<{ url: string; method: string }> = [];
let readyUp = true;
const keys = ['AI_POD_TOKEN', 'AI_FLEET_WAKE', 'AI_FLEET_SLEEP', ...POD_ROLE_IDS.flatMap(role => {
  const suffix = role.toUpperCase().replace(/-/g, '_');
  return [`VAST_POD_URL_${suffix}`, `VAST_POD_EUR_PER_HOUR_${suffix}`];
})];
function configureFleet() {
  vi.stubEnv('AI_POD_TOKEN', 'fixture-runtime-token-at-least-thirty-two-characters');
  for (const role of POD_ROLE_IDS) {
    const suffix = role.toUpperCase().replace(/-/g, '_');
    vi.stubEnv(`VAST_POD_URL_${suffix}`, `https://${role}.example`);
    vi.stubEnv(`VAST_POD_EUR_PER_HOUR_${suffix}`, '.5');
  }
}
beforeEach(() => {
  calls.length = 0; readyUp = true; __resetFleetWakeState(); __resetAiGate(); resetBudgetLimits();
  for (const key of keys) vi.stubEnv(key, '');
  vi.stubEnv('AI_GPU_PROVIDER', 'vast');
  setFleetAutostopHooks({ checkpoint: async () => ({ ok: true, verified: true, snapshotId: 'fixture', revision: 1, persistence: 'MemorySessionPersistence' }) });
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input); calls.push({ url, method: init?.method ?? 'GET' });
    if (url.endsWith('/ready')) return readyUp ? new Response('{"status":"ready"}') : new Response('{}', { status: 503 });
    if (url.endsWith('/ready') === false && /vast\.ai/.test(url)) throw new Error(`App must never call Vast: ${url}`);
    throw new Error(`Unexpected test request: ${url}`);
  }));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); __resetFleetWakeState(); __resetAiGate(); resetBudgetLimits(); });

describe('native Vast fleet replaces retired serverless workersMin/warmup controls', () => {
  it('readiness-checks configured role endpoints without control-plane PATCHes or warmup submissions', async () => {
    configureFleet();
    const report = await wakeFleet();
    expect(report.ok).toBe(true);
    expect(sessionWakeRoles()).toEqual(existingRoles);
    expect(report.roles.filter(role => !role.skipped).map(role => role.role)).toEqual(existingRoles);
    expect(report.roles.filter(role => !role.skipped).every(role => role.warmup?.ok)).toBe(true);
    expect(calls).toHaveLength(existingRoles.length);
    expect(calls.every(call => call.method === 'GET' && call.url.endsWith('/ready'))).toBe(true);
  });
  it('studio startup uses all eight selected physical roles, including the existing-media vis service while Visuals are on', async () => {
    configureFleet(); setVisualsSource(() => true);
    const report = await onSessionStartPods();
    expect(report.blocked).toBeNull();
    expect(report.pods.map(pod => pod.pod)).toEqual([...POD_ROLE_IDS]);
    expect(report.pods.every(pod => pod.state === 'ready' && !pod.startRequested)).toBe(true);
    expect(new Set(calls.map(call => call.url))).toEqual(new Set(POD_ROLE_IDS.map(role => `https://${role}.example/ready`)));
  });
  it('AI off blocks both role readiness wake and physical pod startup before any request', async () => {
    configureFleet(); setAiOperatingMode('off');
    expect((await wakeFleet()).blocked).toBe('ai-off');
    expect((await onSessionStartPods()).blocked).toBe('ai-off');
    expect(calls).toEqual([]);
  });
  it('the role budget guard runs before network access and keeps the same configuration after reset', async () => {
    configureFleet(); setBudgetLimits({ maxEurPerHour: 1 });
    expect((await wakeFleet()).blocked).toBe('budget');
    expect(calls).toEqual([]);
    resetBudgetLimits();
    expect((await wakeFleet()).ok).toBe(true);
    expect(calls).toHaveLength(existingRoles.length);
  });
  it('retired generative visual roles cannot be started by enabling visual AI', async () => {
    configureFleet(); setAiOperatingMode('on-with-visuals');
    const report = await wakeFleet({ roles: ['imageHq', 'videoReal', 'videoAbstract'] });
    expect(report.roles.filter(role => !role.skipped).every(role => !role.configured)).toBe(true);
    expect(calls).toEqual([]);
  });
  it('missing native configuration does not silently reuse legacy endpoint IDs', async () => {
    vi.stubEnv('RP_ENDPOINT_ID', 'retired-endpoint'); vi.stubEnv('RP_AGENT_KEY', 'retired-key');
    const report = await wakeFleet();
    expect(report.roles.every(role => !role.configured)).toBe(true);
    expect(calls).toEqual([]);
  });
  it('AI_FLEET_WAKE=0 prevents requests even with endpoints configured', async () => {
    configureFleet(); vi.stubEnv('AI_FLEET_WAKE', '0');
    const report = await wakeFleet();
    expect(report.roles.every(role => role.error === 'AI_FLEET_WAKE disabled')).toBe(true);
    expect(calls).toEqual([]);
  });
  it('concurrent readiness wakes share one result and one set of probes', async () => {
    configureFleet();
    const [first, second] = await Promise.all([wakeFleet(), wakeFleet()]);
    expect(first).toBe(second); expect(calls).toHaveLength(existingRoles.length);
  });
  it('native sleep writes the checkpoint and leaves deletion to fleet-idle-teardown – no Vast call, even when AI is off', async () => {
    configureFleet(); setAiOperatingMode('off');
    const report = await sleepFleet();
    expect(report.ok).toBe(true);
    expect(report.autostop?.steps).toEqual(['checkpoint']);
    expect(calls).toEqual([]);
  });
  it('an unavailable role sets a wake signal for the lifecycle worker and fails cleanly after the ready timeout', async () => {
    configureFleet(); setVisualsSource(() => true); vi.stubEnv('AI_POD_READY_TIMEOUT_MS', '2500'); vi.stubEnv('AI_POD_READY_POLL_MS', '10');
    readyUp = false;
    const pending = onSessionStartPods();
    await vi.waitFor(() => {
      const pods = (fleetStatus().podStartTriggers as { pods: Array<{ pod: string; wakeWanted: boolean; wakeRequestedAt: number | null }> }).pods;
      expect(pods.every(pod => pod.wakeWanted && typeof pod.wakeRequestedAt === 'number')).toBe(true);
    }, { interval: 5, timeout: 2400 });
    const report = await pending;
    // vis ist Tier 2: der Start wartet absichtlich nicht darauf, der Bericht darf dort noch `starting` zeigen.
    expect(report.pods.filter(pod => pod.pod !== 'vis').every(pod => pod.state === 'failed' && pod.startRequested)).toBe(true);
    await vi.waitFor(() => {
      const after = (fleetStatus().podStartTriggers as { pods: Array<{ state: string; wakeWanted: boolean }> }).pods;
      expect(after.every(pod => pod.state === 'failed' && !pod.wakeWanted)).toBe(true);
    }, { interval: 5, timeout: 5000 });
    expect(calls.every(call => call.method === 'GET' && call.url.endsWith('/ready'))).toBe(true);
  }, 15_000); // 400 ms reichten unter Last nicht einmal für die erste Probe jeder Rolle
  it('the wake signal clears as soon as the worker-resumed pod answers /ready', async () => {
    configureFleet(); vi.stubEnv('AI_POD_READY_TIMEOUT_MS', '2000'); vi.stubEnv('AI_POD_READY_POLL_MS', '10');
    readyUp = false;
    const pending = onSessionStartPods();
    await vi.waitFor(() => expect((fleetStatus().podStartTriggers as { pods: Array<{ wakeWanted: boolean }> }).pods[0].wakeWanted).toBe(true));
    readyUp = true; // Worker hat `gpu-pods.py resume --role` ausgeführt
    const report = await pending;
    expect(report.pods.every(pod => pod.state === 'ready')).toBe(true);
    expect((fleetStatus().podStartTriggers as { pods: Array<{ wakeWanted: boolean }> }).pods.every(pod => !pod.wakeWanted)).toBe(true);
  });
  it('presence never refreshes role activity; only real jobs per role do', async () => {
    configureFleet();
    await onSessionStartPods(); // alle bereit beim ersten Probe: kein Weckwunsch, keine Rollenaktivität
    const act = () => Object.fromEntries((fleetStatus().podStartTriggers as { pods: Array<{ pod: string; lastActivityAt: number | null }> }).pods.map(p => [p.pod, p.lastActivityAt]));
    const before = act();
    noteStudioPresence(3);
    expect(act()).toEqual(before);
    // Zeitstempel haben Millisekunden-Raster: erst weiter, wenn eine neue Aktivität unterscheidbar ist.
    await vi.waitUntil(() => Date.now() > (before.voice ?? 0), { interval: 1 });
    await ensurePodForJob('voice', 'tts' as never);
    const after = act();
    expect(after.voice).not.toBeNull();
    expect(after.voice).not.toBe(before.voice);
    for (const pod of POD_ROLE_IDS.filter(p => p !== 'voice')) expect(after[pod]).toBe(before[pod]);
  });
  it('status inspection is read-only and reports the runtime credential independently of legacy endpoint IDs', () => {
    configureFleet();
    expect(fleetStatus()).toMatchObject({ credentialConfigured: true, aiEnabled: true });
    expect(calls).toEqual([]);
  });
});
