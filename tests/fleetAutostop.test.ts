// @vitest-environment node
/**
 * FLEET-P1-012 · Auto-Stop mit Snapshot – Signalpfad (Betreiber 2026-12-16).
 *
 * Die App hält keinen Vast-Schlüssel und ruft die Vast-API nie auf. Der Auto-Stop
 * schreibt den Session-Checkpoint und vermerkt danach nur einen Abbauwunsch
 * (`teardownWanted`) im Flottenstatus. Löschen nach der Nutzung macht allein
 * `scripts/fleet-idle-teardown.py`, Stoppen on-demand-Rollen während der Nutzung
 * `scripts/vast-lifecycle-worker.py`. Die App erfährt das Ende über `/ready`
 * (`reconcileIdlePods`) und setzt dann lokal `off` und 0,00 €/h.
 *
 * Geprüft: Karenz + Abbruch bei Rückkehr, Checkpoint vor dem Signal, kein
 * einziger Vast-Aufruf, Idempotenz, Checkpoint-Fehlerpfad (Retry, Alarm),
 * Dry-run, Schalter, Idle-Timer ohne Jobs, Abgleich über /ready.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetAiGate, setAiOperatingMode } from '../src/core/ai/aiGate';
import { createSessionRuntime } from '../server/sessionRuntime';
import { MemorySessionPersistence, type AuthoritativeSessionPersistence } from '../src/core/session/authoritativeSession';
import {
  POD_NAME_PREFIX,
  runFleetAutostop,
  setFleetAutostopHooks,
  type CheckpointProof,
} from '../src/core/ai/orchestrator/fleetAutostop';
import { __resetFleetWakeState, fleetStatus, onStudioPresence, sleepFleet } from '../src/core/ai/orchestrator/fleetWake';
import { POD_ROLE_IDS } from '../src/core/ai/orchestrator/podRouting';
import { reconcileIdlePods, setPodWakeKillSwitch, __resetPodStartTriggers } from '../src/core/ai/orchestrator/podStartTriggers';
import { VastProvider } from '../src/core/ai/orchestrator/vastProvider';

const TOKEN = 't'.repeat(40);
const envName = (r: string) => r.toUpperCase().replace(/-/g, '_');
const KEYS = [
  'AI_FLEET_MODE', 'AI_POD_TOKEN', 'AI_MODE', 'AI_OPERATING_MODE', 'AI_FLEET_WAKE', 'AI_FLEET_SLEEP',
  'AI_MAX_AI_EUR_PER_HOUR', 'AI_POD_READY_TIMEOUT_MS', 'AI_POD_READY_POLL_MS', 'AI_BRAIN_KEEPWARM_GRACE_MS',
  'AI_FLEET_AUTOSTOP', 'AI_FLEET_AUTOSTOP_DRYRUN', 'AI_FLEET_AUTOSTOP_GRACE_MS', 'AI_FLEET_AUTOSTOP_IDLE_MS',
  'AI_FLEET_AUTOSTOP_RETRIES', 'AI_FLEET_AUTOSTOP_RETRY_MS', 'AI_POD_AUTOSTOP_IDLE_MS',
  ...POD_ROLE_IDS.map(r => `VAST_POD_EUR_PER_HOUR_${envName(r)}`),
  ...POD_ROLE_IDS.map((r) => `VAST_POD_URL_${envName(r)}`),
];

interface Call { url: string; method: string }

let calls: Call[] = [];
/** Reihenfolge der Ereignisse (checkpoint, …) – Nachweis Snapshot vor Signal. */
let order: string[] = [];
/** Antwortet /ready noch? (vom Worker gestoppte Pods antworten nicht). */
let podsUp = true;
let alarms: Array<{ message: string; details: Record<string, unknown> }> = [];
let logs: Array<Record<string, unknown>> = [];
let errorLines: string[] = [];

function mockPods(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.endsWith('/ready')) return podsUp ? json({ status: 'ready' }) : json({ error: 'down' }, 503);
    if (url.endsWith('/runsync')) return json({ id: 'j1', status: 'COMPLETED', output: { status: 'success', result: { ok: 1 } } });
    if (url.endsWith('/run')) return json({ id: 'j2', status: 'IN_QUEUE' });
    return json({ id: 'j2', status: 'COMPLETED', output: { status: 'success', result: { ok: 2 } } });
  }));
}

function captureLogs(): void {
  const grab = (line: unknown) => {
    try { logs.push(JSON.parse(String(line)) as Record<string, unknown>); } catch { /* fremde Zeile */ }
  };
  vi.spyOn(console, 'log').mockImplementation(grab);
  vi.spyOn(console, 'warn').mockImplementation(grab);
  vi.spyOn(console, 'error').mockImplementation((line: unknown) => {
    errorLines.push(String(line));
    grab(line);
  });
}

function podsMode(): void {
  process.env.AI_GPU_PROVIDER = 'vast';
  process.env.AI_POD_TOKEN = TOKEN;
  process.env.AI_POD_READY_POLL_MS = '10';
  process.env.AI_POD_READY_TIMEOUT_MS = '2000';
  process.env.AI_FLEET_AUTOSTOP_GRACE_MS = '30';
  process.env.AI_FLEET_AUTOSTOP_RETRY_MS = '1';
  for (let i = 0; i < POD_ROLE_IDS.length; i++) {
    process.env[`VAST_POD_URL_${envName(POD_ROLE_IDS[i])}`] = `https://pod${i}.example`;
    process.env[`VAST_POD_EUR_PER_HOUR_${envName(POD_ROLE_IDS[i])}`] = '.5';
  }
}

const okCheckpoint = (): Promise<CheckpointProof> => {
  order.push('checkpoint');
  return Promise.resolve({ ok: true, snapshotId: 'snap-1', revision: 7, verified: true, persistence: 'MemorySessionPersistence' });
};

function wireHooks(checkpoint: () => Promise<CheckpointProof> = okCheckpoint): void {
  setFleetAutostopHooks({
    checkpoint,
    alarm: (message, details) => { alarms.push({ message, details }); },
  });
}

/** Jeder Aufruf außer den Pod-Endpunkten wäre ein Steuerebenen-Aufruf. */
const controlPlaneCalls = () => calls.filter((c) => !/^https:\/\/pod\d\.example\//.test(c.url) || c.method === 'DELETE' || c.method === 'PUT');
const lastAutostop = () => (fleetStatus().autostop as { lastReport: Record<string, unknown> | null }).lastReport;
const teardownWanted = () => (fleetStatus().autostop as { teardownWanted: { reason: string } | null }).teardownWanted;
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('FLEET-P1-012: Auto-Stop mit Snapshot (nur Signal, kein Vast-Aufruf)', () => {
  beforeEach(() => {
    process.env.AI_GPU_PROVIDER = 'vast';
    for (const k of KEYS) delete process.env[k];
    __resetAiGate();
    __resetFleetWakeState();
    __resetPodStartTriggers();
    calls = [];
    order = [];
    alarms = [];
    logs = [];
    errorLines = [];
    podsUp = true;
    mockPods();
    captureLogs();
  });
  afterEach(() => {
    delete process.env.AI_GPU_PROVIDER;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const k of KEYS) delete process.env[k];
    __resetFleetWakeState();
    __resetAiGate();
  });

  it('Präfix = namePrefix aus deploy/gpu/pod-fleet.json', () => {
    const fleet = JSON.parse(readFileSync(fileURLToPath(new URL('../deploy/gpu/pod-fleet.json', import.meta.url)), 'utf8')) as { namePrefix: string };
    expect(POD_NAME_PREFIX).toBe(fleet.namePrefix);
  });

  it('letzter Nutzer geht → Karenz → Checkpoint, dann Abbauwunsch; kein Vast-Aufruf; /ready-Abgleich → 0,00 €/h', async () => {
    podsMode();
    wireHooks();
    await onStudioPresence(1);
    const before = fleetStatus().autostop as { runningPods: number; costMeter: { running: boolean } };
    expect(before.runningPods).toBe(POD_ROLE_IDS.length);
    expect(before.costMeter.running).toBe(true);

    onStudioPresence(0);
    expect(teardownWanted()).toBeNull(); // Karenz läuft noch
    await vi.waitFor(() => expect(lastAutostop()).not.toBeNull(), { timeout: 2000 });

    const report = lastAutostop() as Record<string, unknown>;
    expect(report).toMatchObject({ reason: 'presence-grace', ok: true, aborted: null, dryRun: false, teardownSignalled: true, alarm: false });
    expect(report.steps).toEqual(['checkpoint', 'signal']);
    expect(order[0]).toBe('checkpoint');
    expect(teardownWanted()).toMatchObject({ reason: 'presence-grace' });
    expect(controlPlaneCalls()).toEqual([]);

    // Die App beendet nichts selbst: der Zustand bleibt, bis /ready nicht mehr antwortet.
    expect((fleetStatus().autostop as { runningPods: number }).runningPods).toBe(POD_ROLE_IDS.length);
    podsUp = false; // fleet-idle-teardown.py hat gelöscht
    process.env.AI_POD_AUTOSTOP_IDLE_MS = '0';
    const reconcile = await reconcileIdlePods();
    expect(reconcile.markedOff.sort()).toEqual([...POD_ROLE_IDS].sort());
    const status = fleetStatus() as {
      autostop: { runningPods: number; costLine: string; costMeter: { running: boolean; costLine: string } };
      podStartTriggers: { budget: { activePods: number; eurPerHour: number; costLine: string } };
    };
    expect(status.autostop.runningPods).toBe(0);
    expect(status.autostop.costLine).toBe('0,00 €/h');
    expect(status.autostop.costMeter).toMatchObject({ running: false, costLine: '0,00 €/h' });
    expect(status.podStartTriggers.budget).toMatchObject({ activePods: 0, eurPerHour: 0, costLine: '0,00 €/h' });
    expect(controlPlaneCalls()).toEqual([]);
  });

  it('Rückkehr innerhalb der Karenz bricht ab: kein Checkpoint, kein Abbauwunsch', async () => {
    podsMode();
    process.env.AI_FLEET_AUTOSTOP_GRACE_MS = '60';
    wireHooks();
    await onStudioPresence(1);
    onStudioPresence(0);
    await sleepMs(10);
    await onStudioPresence(1);
    await sleepMs(120);
    expect(order).not.toContain('checkpoint');
    expect(teardownWanted()).toBeNull();
    expect(lastAutostop()).toBeNull();
    expect(logs.some((l) => l.msg === 'brain keep-warm: rejoin within grace, sleep cancelled')).toBe(true);
  });

  it('Rückkehr während des Checkpoints bricht VOR dem Signal ab', async () => {
    podsMode();
    wireHooks(async () => {
      order.push('checkpoint');
      void onStudioPresence(1); // jemand kommt zurück, während der Snapshot läuft
      return { ok: true, snapshotId: 'snap-2', verified: true };
    });
    await onStudioPresence(1);
    onStudioPresence(0);
    await vi.waitFor(() => expect(lastAutostop()).not.toBeNull(), { timeout: 2000 });
    expect(lastAutostop()).toMatchObject({ aborted: 'rejoined', ok: true, steps: ['checkpoint'], teardownSignalled: false });
    expect(teardownWanted()).toBeNull();
  });

  it('Rückkehr nach dem Signal hebt den Abbauwunsch auf', async () => {
    podsMode();
    wireHooks();
    await runFleetAutostop('manual');
    expect(teardownWanted()).not.toBeNull();
    await onStudioPresence(1);
    expect(teardownWanted()).toBeNull();
  });

  it('idempotent: parallele Aufrufe teilen den Lauf', async () => {
    podsMode();
    wireHooks();
    const [a, b] = [runFleetAutostop('manual'), runFleetAutostop('manual')];
    expect(a).toBe(b);
    expect((await a).ok).toBe(true);
    expect(order.filter((o) => o === 'checkpoint')).toHaveLength(1);
    expect((await runFleetAutostop('manual'))).toMatchObject({ ok: true, teardownSignalled: true, alarm: false });
    expect(controlPlaneCalls()).toEqual([]);
  });

  it('Checkpoint scheitert → Retry + Alarm, Abbauwunsch trotzdem (Pods halten keinen Session-Zustand)', async () => {
    podsMode();
    let attempts = 0;
    wireHooks(async () => {
      attempts += 1;
      order.push('checkpoint');
      throw new Error('redis down');
    });
    const report = await runFleetAutostop('manual');
    expect(attempts).toBe(3);
    expect(report.checkpoint).toMatchObject({ ok: false, error: 'redis down' });
    expect(report.alarm).toBe(true);
    expect(alarms[0].message).toMatch(/Checkpoint/);
    expect(errorLines.some((l) => l.includes('[fleet-autostop] ALARM'))).toBe(true);
    expect(report.steps).toEqual(['checkpoint', 'signal']);
    expect(report.teardownSignalled).toBe(true);
  });

  it('Dry-run: Checkpoint, aber kein Abbauwunsch; Zustand und Kosten unverändert', async () => {
    podsMode();
    process.env.AI_FLEET_AUTOSTOP_DRYRUN = '1';
    wireHooks();
    await onStudioPresence(1);
    onStudioPresence(0);
    await vi.waitFor(() => expect(lastAutostop()).not.toBeNull(), { timeout: 2000 });
    expect(lastAutostop()).toMatchObject({ dryRun: true, ok: true, steps: ['checkpoint', 'signal'], teardownSignalled: false });
    expect(teardownWanted()).toBeNull();
    expect((fleetStatus().autostop as { runningPods: number }).runningPods).toBe(POD_ROLE_IDS.length);
  });

  it('AI_FLEET_AUTOSTOP=0: kein Lauf nach der Karenz; sleepFleet meldet den Grund', async () => {
    podsMode();
    process.env.AI_FLEET_AUTOSTOP = '0';
    process.env.AI_BRAIN_KEEPWARM_GRACE_MS = '20';
    wireHooks();
    await onStudioPresence(1);
    onStudioPresence(0);
    await sleepMs(80);
    expect(teardownWanted()).toBeNull();
    expect(controlPlaneCalls()).toEqual([]);
    const sleep = await sleepFleet();
    expect(sleep.roles[0].error).toMatch(/AI_FLEET_AUTOSTOP=0/);
  });

  it('Kill-Switch und AI aus sperren nur das Starten – der Abbauwunsch läuft', async () => {
    podsMode();
    wireHooks();
    setPodWakeKillSwitch(() => true);
    setAiOperatingMode('off');
    const report = await runFleetAutostop('manual');
    expect(report).toMatchObject({ ok: true, teardownSignalled: true });
  });

  it('Idle-Timer: Pods durch Auftrag gestartet, niemand im Studio → nach dem Idle-Fenster Abbauwunsch', async () => {
    podsMode();
    process.env.AI_FLEET_AUTOSTOP_IDLE_MS = '40';
    wireHooks();
    await new VastProvider('voiceGen').run('tts', 'qwen3-tts-17b', { text: 'hallo' });
    expect(teardownWanted()).toBeNull();
    await vi.waitFor(() => expect(lastAutostop()).not.toBeNull(), { timeout: 3000 });
    expect(lastAutostop()).toMatchObject({ reason: 'idle-no-jobs', ok: true, teardownSignalled: true });
    expect(order[0]).toBe('checkpoint');
    expect(controlPlaneCalls()).toEqual([]);
  });

  it('Idle-Timer feuert nicht, solange jemand im Studio ist', async () => {
    podsMode();
    process.env.AI_FLEET_AUTOSTOP_IDLE_MS = '20';
    wireHooks();
    await onStudioPresence(1);
    await new VastProvider('voiceGen').run('tts', 'qwen3-tts-17b', { text: 'hallo' });
    await sleepMs(100);
    expect(teardownWanted()).toBeNull();
    expect(lastAutostop()).toBeNull();
  });

  it('sleepFleet im Pod-Modus läuft über den Auto-Stop (bei leerer Session)', async () => {
    podsMode();
    wireHooks();
    const report = await sleepFleet();
    expect(report.autostop).toMatchObject({ reason: 'sleep-fleet', ok: true, teardownSignalled: true });
    expect(controlPlaneCalls()).toEqual([]);
  });
});

describe('FLEET-P1-012: Hetzner lifecycle.sh stop --dry-run (INFRA-HETZNER-022-Pfad)', () => {
  it('zeigt Snapshot → Retention → Löschen, ohne einen einzigen API-/SSH-Aufruf', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lifecycle-dry-'));
    const log = join(dir, 'calls.log');
    // Stubs: jeder Aufruf von curl/ssh würde protokolliert.
    for (const tool of ['curl', 'ssh']) {
      const stub = join(dir, tool);
      writeFileSync(stub, `#!/usr/bin/env bash\necho "${tool} $*" >> "${log}"\n`);
      chmodSync(stub, 0o755);
    }
    const script = fileURLToPath(new URL('../scripts/hetzner/lifecycle.sh', import.meta.url));
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}`, LIFECYCLE_ENV_FILE: join(dir, 'missing.env') };
    delete env.HCLOUD_TOKEN;
    const run = spawnSync('bash', [script, 'stop', '--dry-run'], { env, encoding: 'utf8' });
    expect(run.status).toBe(0);
    const out = run.stdout;
    expect(out).toContain('DRY-RUN lifecycle.sh stop');
    expect(out).toMatch(/audiomonastry-app-1: würde Snapshot 'audiomonastry-app-1-auto-/);
    expect(out.indexOf('würde Snapshot')).toBeLessThan(out.indexOf('delete-fleet.sh --yes'));
    expect(out).toContain('Ausgeführt wurde nichts');
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').toBe('');
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('FLEET-P1-012: sessionRuntime.checkpoint() – Nachweis vor dem Stop', () => {
  it('schreibt Persistenz + Snapshot und liest ihn geprüft zurück (inkl. Studio-Store)', async () => {
    const runtime = createSessionRuntime({ log: () => {} });
    const persistence = new MemorySessionPersistence();
    runtime.setPersistence(persistence);
    expect(runtime.session.storeSet('mixer.settings', '{"gain":3}', 'u1').ok).toBe(true);
    const proof = await runtime.checkpoint();
    expect(proof).toMatchObject({ ok: true, verified: true, persistence: 'MemorySessionPersistence', studioStoreKeys: 1 });
    const saved = await persistence.load();
    expect(saved?.revision).toBe(proof.revision);
    expect(saved?.studioStore?.[0]?.[0]).toBe('mixer.settings');
    const latest = await runtime.getSnapshotStore().restore('latest');
    expect(latest?.id).toBe(proof.snapshotId);
    expect(latest?.checksum).toBe(proof.checksum);
    runtime.stop();
  });

  it('wirft, wenn die Persistenz nicht schreiben kann (Aufrufer alarmiert)', async () => {
    const runtime = createSessionRuntime({ log: () => {} });
    const broken: AuthoritativeSessionPersistence = {
      load: async () => null,
      save: async () => { throw new Error('disk full'); },
    };
    runtime.setPersistence(broken);
    await expect(runtime.checkpoint()).rejects.toThrow('disk full');
    runtime.stop();
  });
});
