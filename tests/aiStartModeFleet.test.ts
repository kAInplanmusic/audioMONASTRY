// @vitest-environment node
/**
 * TODO.md Abschnitt 4: 0.4 CPU-Fallback, S2-U Startmodi, fehlender Pod-Preis,
 * Tiering-Regel. Kein echter Vast-Aufruf: `fetch` ist gemockt und muss in den
 * Simulations-/Sperrpfaden unberührt bleiben.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetAiGate, getAiOperatingMode, setAiOperatingMode } from '../src/core/ai/aiGate';
import {
  __resetAiStartMode,
  aiStartModeStatus,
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
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    const report = await onSessionStartPods();
    expect(report.blocked).toBe('simulation');
    expect(report.pods.length).toBe(POD_ROLE_IDS.length);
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
    process.env.VAST_API_KEY = 'dummy-key-for-test';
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

  it('"AI on" ohne Schlüssel bleibt aus (fail-closed)', async () => {
    const checkAccount = vi.fn(async () => ({ creditUsd: 100 }));
    const status = await applyAiStartMode('ai-on', { apiKey: () => '', checkAccount });
    expect(status.health).toBe('blocked');
    expect(status.message).toMatch(/Schlüssel fehlt/);
    expect(getAiOperatingMode()).toBe('off');
    expect(checkAccount).not.toHaveBeenCalled();
  });

  it('"AI on" mit zu wenig, unlesbarem oder nicht prüfbarem Guthaben bleibt aus', async () => {
    const low = await applyAiStartMode('ai-on', { apiKey: () => 'k', minCreditUsd: 10, checkAccount: async () => ({ creditUsd: 3 }) });
    expect(low.health).toBe('blocked');
    expect(low.message).toMatch(/unter Mindestguthaben/);
    const nan = await applyAiStartMode('ai-on', { apiKey: () => 'k', checkAccount: async () => ({ creditUsd: Number.NaN }) });
    expect(nan.health).toBe('blocked');
    const err = await applyAiStartMode('ai-on', { apiKey: () => 'k', checkAccount: async () => { throw new Error('HTTP 401'); } });
    expect(err.health).toBe('blocked');
    expect(err.message).toMatch(/HTTP 401/);
    expect(getAiOperatingMode()).toBe('off');
    expect(aiStartModeStatus().health).toBe('blocked');
  });

  it('"AI on" mit Schlüssel und Guthaben schaltet die GPU-Modi frei', async () => {
    const status = await applyAiStartMode('ai-on', { apiKey: () => 'k', minCreditUsd: 10, checkAccount: async () => ({ creditUsd: 14.72 }) });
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

  it('meldet nur die Pods ohne Preis', () => {
    process.env.VAST_POD_EUR_PER_HOUR_BRAIN = '0.8';
    expect(missingPodPrices(['brain', 'ears'])).toEqual(['ears']);
  });
});

describe('7 Tiering-Regel (nur Logik)', () => {
  it('Abruf nur bei gemessener Bereitzeit < 30 s, sonst und bei unbekannt always-on', () => {
    expect(ON_DEMAND_MAX_READY_SECONDS).toBe(30);
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 12 })).toBe('on-demand');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 29.9 })).toBe('on-demand');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: 30 })).toBe('always-on');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: null })).toBe('always-on');
    expect(effectiveStartMode({ startMode: 'on-demand', measuredReadySeconds: Number.NaN })).toBe('always-on');
    expect(effectiveStartMode({ startMode: 'always-on', measuredReadySeconds: 5 })).toBe('always-on');
    expect(decideTiering('x', { startMode: 'on-demand', measuredReadySeconds: null }).reason).toMatch(/unbekannt/);
  });

  it('heutige Flotte: acht Rollen, Bereitzeit unbekannt, alle always-on', () => {
    const decisions = fleetTieringDecisions();
    expect(decisions).toHaveLength(8);
    for (const d of decisions) {
      expect(d.measuredReadySeconds, d.role).toBeNull();
      expect(d.effective, d.role).toBe('always-on');
    }
  });
});
