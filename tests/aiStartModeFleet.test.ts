// @vitest-environment node
/**
 * TODO.md Abschnitt 4: 0.4 CPU-Fallback, S2-U Startmodi, fehlender Pod-Preis,
 * Tiering-Regel. Kein echter Vast-Aufruf: `fetch` ist gemockt und muss in den
 * Simulations-/Sperrpfaden unberührt bleiben.
 */
import { setVisualsSource } from '../src/core/ai/aiGate';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetAiGate, getAiOperatingMode, setAiOperatingMode } from '../src/core/ai/aiGate';
import {
  __resetAiStartMode,
  aiStartModeStatus,
  noteWorkerCredit,
  verifyAiOnSwitch,
  applyAiStartMode,
  fleetHealth,
  initAiStartModeFromEnv,
  parseAiStartMode,
} from '../src/core/ai/orchestrator/aiStartMode';
import { __resetFleetWakeState, fleetStatus, wakeFleet } from '../src/core/ai/orchestrator/fleetWake';
import { POD_ROLE_IDS } from '../src/core/ai/orchestrator/podRouting';
import {
  __resetPodStartTriggers,
  ensurePodForJob,
  missingPodPrices,
  onSessionStartPods,
  PodWakeBlockedError,
} from '../src/core/ai/orchestrator/podStartTriggers';
import {
  decideTiering,
  effectiveStartMode,
  fleetTieringDecisions,
  ON_DEMAND_MAX_READY_SECONDS,
} from '../src/core/ai/orchestrator/fleetTiering';

const envKey = (prefix: string, role: string) => `${prefix}${role.toUpperCase().replace(/-/g, '_')}`;
const KEYS = [
  'AI_FLEET_MODE', 'AI_POD_TOKEN', 'AI_MODE', 'AI_OPERATING_MODE', 'AI_START_MODE', 'AI_MIN_VAST_CREDIT_USD',
  'VAST_API_KEY', 'AI_FLEET_WAKE', 'AI_GPU_PROVIDER',
  ...POD_ROLE_IDS.flatMap((r) => [envKey('VAST_POD_ID_', r), envKey('VAST_POD_URL_', r), envKey('VAST_POD_EUR_PER_HOUR_', r)]),
];

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  __resetAiGate();
  __resetAiStartMode();
  __resetPodStartTriggers();
  __resetFleetWakeState();
  process.env.AI_FLEET_MODE = 'pods';
  process.env.AI_POD_TOKEN = 'q'.repeat(40);
  for (const r of POD_ROLE_IDS) {
    process.env[envKey('VAST_POD_ID_', r)] = `${r.replace(/-/g, '')}pod1`;
    process.env[envKey('VAST_POD_URL_', r)] = `https://${r.replace(/-/g, '')}pod1.example`;
  }
  fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of KEYS) delete process.env[k];
  __resetAiGate();
  __resetAiStartMode();
  __resetPodStartTriggers();
  __resetFleetWakeState();
});

describe('0.4 CPU-Fallback (pseudo-gpu) ist degraded und nie ein GPU-Erfolg', () => {
  it('fleetStatus meldet degraded, kein Pod zählt als bereit', () => {
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    const status = fleetStatus() as Record<string, any>;
    expect(status.health).toBe('degraded');
    expect(status.gpuSuccessPossible).toBe(false);
    expect(status.startMode.countsAsGpuReady).toBe(false);
    expect(status.podStartTriggers.pods.some((p: any) => p.countsAsGpuReady)).toBe(false);
  });

  it('schlägt fehl, wenn pseudo-gpu "ready" liefert (Session-Start, Job, Wake)', async () => {
    // Ohne Visuals-Schalter gehört der vis-Pod nicht zum Session-Start.
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    const report = await onSessionStartPods();
    expect(report.blocked).toBe('simulation');
    expect(report.pods.length).toBe(POD_ROLE_IDS.length - 1);
    expect(report.pods.every((p) => p.state !== 'ready')).toBe(true);
    await expect(ensurePodForJob('brain', 'llm')).rejects.toBeInstanceOf(PodWakeBlockedError);
    const wake = await wakeFleet({ purpose: 'session' });
    expect(wake.ok).toBe(false);
    expect(wake.blocked).toBe('simulation');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('"AI on" ist nicht degraded', () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    expect(fleetHealth()).toBe('ok');
  });
});

describe('S2-U Startmodi', () => {
  it('liest AI_START_MODE', () => {
    expect(parseAiStartMode('simulation')).toBe('ai-simulation');
    expect(parseAiStartMode('on')).toBe('ai-on');
    expect(parseAiStartMode('')).toBeNull();
    expect(parseAiStartMode('irgendwas')).toBeNull();
  });

  it('"AI simulation" ruft weder Guthabenprüfung noch Vast auf und ist nie bereit', async () => {
    process.env.AI_START_MODE = 'simulation';
    const checkAccount = vi.fn(async () => ({ creditUsd: 100 }));
    const status = await initAiStartModeFromEnv({ checkAccount });
    expect(status.startMode).toBe('ai-simulation');
    expect(status.health).toBe('degraded');
    expect(status.countsAsGpuReady).toBe(false);
    expect(status.aiOnVerified).toBe(false);
    expect(getAiOperatingMode()).toBe('pseudo-gpu');
    expect(checkAccount).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect((fleetStatus() as any).startMode.startMode).toBe('ai-simulation');
  });

  it('"AI on" ohne Guthabenbericht des Lifecycle-Workers bleibt beim lokalen Ersatz (fail-closed, kein Vast-Aufruf)', async () => {
    const status = await applyAiStartMode('ai-on');
    expect(status.health).toBe('blocked');
    expect(status.message).toMatch(/kein Guthabenbericht des Lifecycle-Workers/);
    expect(getAiOperatingMode()).toBe('pseudo-gpu');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('veralteter Worker-Bericht sperrt; ein frischer Bericht hebt die eigene Startsperre einmal auf', async () => {
    await noteWorkerCredit(50, Date.now() - 11 * 60 * 1000);
    expect((await applyAiStartMode('ai-on')).message).toMatch(/veraltet/);
    expect(getAiOperatingMode()).toBe('pseudo-gpu');
    expect(await noteWorkerCredit(Number.NaN)).toBe(false);
    expect(await noteWorkerCredit(50)).toBe(true);
    expect(aiStartModeStatus().aiOnVerified).toBe(true);
    expect(getAiOperatingMode()).toBe('on-no-visuals');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['off', 'pseudo-gpu'] as const)('ein Worker-Bericht hebt ein manuelles %s nie auf', async (mode) => {
    await applyAiStartMode('ai-on');
    await verifyAiOnSwitch(mode); // POST /api/ai/mode
    setAiOperatingMode(mode, { source: 'api' });
    await noteWorkerCredit(50);
    expect(getAiOperatingMode()).toBe(mode);
  });

  it('"AI on" mit zu wenig, unlesbarem oder nicht prüfbarem Guthaben bleibt beim lokalen Ersatz', async () => {
    const low = await applyAiStartMode('ai-on', { minCreditUsd: 10, checkAccount: async () => ({ creditUsd: 3 }) });
    expect(low.health).toBe('blocked');
    expect(low.message).toMatch(/unter Mindestguthaben/);
    const nan = await applyAiStartMode('ai-on', { checkAccount: async () => ({ creditUsd: Number.NaN }) });
    expect(nan.health).toBe('blocked');
    const err = await applyAiStartMode('ai-on', { checkAccount: async () => { throw new Error('HTTP 401'); } });
    expect(err.health).toBe('blocked');
    expect(err.message).toMatch(/HTTP 401/);
    expect(getAiOperatingMode()).toBe('pseudo-gpu');
    expect(aiStartModeStatus().health).toBe('blocked');
  });

  it('"AI on" mit Guthaben schaltet die GPU-Modi frei', async () => {
    const status = await applyAiStartMode('ai-on', { minCreditUsd: 10, checkAccount: async () => ({ creditUsd: 14.72 }) });
    expect(status.aiOnVerified).toBe(true);
    expect(status.health).toBe('ok');
    expect(getAiOperatingMode()).toBe('on-no-visuals');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('6 Fehlender Pod-Preis', () => {
  it('blockt mit verständlicher Meldung statt "Infinity €/h", ohne Netzwerkaufruf', async () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    expect(missingPodPrices(['brain', 'ears'])).toEqual(['brain', 'ears']);
    const report = await onSessionStartPods();
    expect(report.blocked).toBe('budget');
    expect(report.message).toMatch(/Preis für Pod brain fehlt/);
    expect(report.message).toMatch(/VAST_POD_EUR_PER_HOUR_BRAIN/);
    expect(report.message).not.toMatch(/Infinity/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('eine beim Start gescheiterte Rolle (ohne Adresse und Preis) sperrt nur sich selbst', async () => {
    for (const role of POD_ROLE_IDS) process.env[envKey('VAST_POD_EUR_PER_HOUR_', role)] = '0.3';
    delete process.env.VAST_POD_URL_BRAIN;
    delete process.env.VAST_POD_EUR_PER_HOUR_BRAIN;
    const report = await onSessionStartPods();
    expect(report.blocked).toBeNull();
    const brain = report.pods.find((p) => p.pod === 'brain');
    expect(brain).toMatchObject({ state: 'blocked', block: 'disabled' });
    expect(brain?.message).toMatch(/brain ist nicht gestartet/);
    expect(report.pods.filter((p) => !['brain', 'vis'].includes(p.pod)).every((p) => p.state === 'ready')).toBe(true);
    // Sobald der Lifecycle-Worker Adresse und Preis meldet, läuft sie ohne Neustart mit.
    process.env.VAST_POD_URL_BRAIN = 'https://brainneu.example';
    process.env.VAST_POD_EUR_PER_HOUR_BRAIN = '0.3';
    expect((await ensurePodForJob('brain', 'llm')).state).toBe('ready');
  });

  it('meldet nur die Pods ohne Preis', () => {
    process.env.VAST_POD_EUR_PER_HOUR_BRAIN = '0.8';
    expect(missingPodPrices(['brain', 'ears'])).toEqual(['ears']);
  });
});

describe('7 Tiering-Regel (nur Logik)', () => {
  it('Abruf nur bei gemessener Bereitzeit ≤ 60 s, sonst und bei unbekannt always-on', () => {
    expect(ON_DEMAND_MAX_READY_SECONDS).toBe(60);
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 12 })).toBe('on-demand');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 60 })).toBe('on-demand');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 60.1 })).toBe('always-on');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: null })).toBe('always-on');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: Number.NaN })).toBe('always-on');
    expect(effectiveStartMode({ startMode: 'always-on', measuredReadySeconds: 5 })).toBe('always-on');
    expect(decideTiering('x', { startMode: 'on-demand', measuredReadySeconds: null }).reason).toMatch(/unbekannt/);
  });

  it('heutige Flotte: acht Rollen, vier Abruf-Rollen (Betreiber 2026-12-30), voice erst mit Messwert', () => {
    const decisions = fleetTieringDecisions();
    expect(decisions).toHaveLength(8);
    for (const d of decisions) {
      expect(d.effective, d.role).toBe(['song', 'music', 'studio'].includes(d.role) ? 'on-demand' : 'always-on');
    }
    expect(decisions.filter((d) => d.configured === 'on-demand').map((d) => d.role).sort()).toEqual(['music', 'song', 'studio', 'voice']);
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 120, maxReadySeconds: 120 })).toBe('on-demand');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 121, maxReadySeconds: 120 })).toBe('always-on');
    expect(Object.fromEntries(decisions.map((d) => [d.role, d.measuredReadySeconds]))).toEqual({
      brain: 46, ears: 39, voice: null, music: 102, studio: 116, 'audio-brain': 41, song: 44, vis: null,
    });
  });
});

describe('3.4 vis blockiert den gemeinsamen Start nie (Tier 2)', () => {
  const priceAll = (except: string[] = []) => {
    for (const r of POD_ROLE_IDS) if (!except.includes(r)) process.env[envKey('VAST_POD_EUR_PER_HOUR_', r)] = '0.3';
  };

  it('vis ohne Preis und ohne URL: übrige Rollen starten, nur vis ist gesperrt', async () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    setVisualsSource(() => true);
    priceAll(['vis']);
    delete process.env.VAST_POD_URL_VIS;
    const report = await onSessionStartPods();
    expect(report.blocked).toBeNull();
    const vis = report.pods.find((p) => p.pod === 'vis');
    expect(vis?.state).toBe('blocked');
    expect(report.pods.filter((p) => p.pod !== 'vis').every((p) => p.state === 'ready')).toBe(true);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes('vispod1'))).toBe(false);
  });

  it('ein hängender vis-Pod wird nicht abgewartet', async () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    setVisualsSource(() => true);
    priceAll();
    fetchMock.mockImplementation(async (url: string) => (String(url).includes('vispod1')
      ? new Promise<Response>(() => {})
      : new Response('{}', { status: 200 })));
    const report = await onSessionStartPods();
    expect(report.blocked).toBeNull();
    expect(report.pods.find((p) => p.pod === 'brain')?.state).toBe('ready');
    expect(report.pods.find((p) => p.pod === 'vis')?.state).toBe('starting');
  });
});
