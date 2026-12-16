// @vitest-environment node
/** S2-U Rest: Umschaltung auf „AI on“ prüft das Worker-Guthaben wie beim Start. Kein echter Vast-Aufruf. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetAiGate, setAiOperatingMode } from '../src/core/ai/aiGate';
import {
  __resetAiStartMode,
  aiStartModeStatus,
  applyAiStartMode,
  noteWorkerCredit,
  verifyAiOnSwitch,
} from '../src/core/ai/orchestrator/aiStartMode';

beforeEach(() => {
  delete process.env.AI_START_MODE;
  delete process.env.AI_MIN_VAST_CREDIT_USD;
  __resetAiGate();
  __resetAiStartMode();
  setAiOperatingMode('off', { source: 'test' });
});
afterEach(() => { delete process.env.AI_START_MODE; });

describe('verifyAiOnSwitch', () => {
  it('ohne Startmodus bleibt das bisherige Verhalten (keine Prüfung, kein Kontoaufruf)', async () => {
    const checkAccount = vi.fn();
    expect(await verifyAiOnSwitch('on-no-visuals', { checkAccount })).toEqual({ allowed: true, checked: false });
    expect(checkAccount).not.toHaveBeenCalled();
  });

  it('lehnt ohne Guthabenbericht des Lifecycle-Workers mit klarer Meldung ab', async () => {
    process.env.AI_START_MODE = 'simulation';
    const result = await verifyAiOnSwitch('on-no-visuals');
    expect(result).toEqual({ allowed: false, message: expect.stringMatching(/kein Guthabenbericht des Lifecycle-Workers/) });
  });

  it('erlaubt mit frischem Worker-Bericht ohne eigenen Vast-Aufruf', async () => {
    process.env.AI_START_MODE = 'simulation';
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await noteWorkerCredit(25);
    expect(await verifyAiOnSwitch('on-no-visuals')).toEqual({ allowed: true, checked: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('lehnt bei zu geringem Guthaben ab (AI_MIN_VAST_CREDIT_USD) und meldet es im Status', async () => {
    process.env.AI_MIN_VAST_CREDIT_USD = '12';
    await applyAiStartMode('ai-simulation');
    const result = await verifyAiOnSwitch('on-with-visuals', { checkAccount: async () => ({ creditUsd: 5 }) });
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.message).toMatch(/5\.00 \$ unter Mindestguthaben 12\.00 \$/);
    expect(aiStartModeStatus().startMode).toBe('ai-simulation');
    expect(aiStartModeStatus().message).toMatch(/Mindestguthaben/);
  });

  it('lehnt bei fehlgeschlagener Guthabenprüfung ab (fail-closed)', async () => {
    process.env.AI_START_MODE = 'on';
    const result = await verifyAiOnSwitch('on-no-visuals', { checkAccount: async () => { throw new Error('HTTP 401'); } });
    expect(result.allowed).toBe(false);
  });

  it('erlaubt mit Guthaben und setzt den Status auf AI on geprüft', async () => {
    process.env.AI_START_MODE = 'simulation';
    const result = await verifyAiOnSwitch('on-no-visuals', { checkAccount: async () => ({ creditUsd: 20 }) });
    expect(result).toEqual({ allowed: true, checked: true });
    expect(aiStartModeStatus()).toMatchObject({ startMode: 'ai-on', aiOnVerified: true, creditUsd: 20 });
  });

  it('prüft weder beim Ausschalten noch zwischen zwei AI-on-Modi', async () => {
    process.env.AI_START_MODE = 'on';
    const checkAccount = vi.fn();
    expect((await verifyAiOnSwitch('off', { checkAccount })).allowed).toBe(true);
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    expect((await verifyAiOnSwitch('on-with-visuals', { checkAccount })).allowed).toBe(true);
    expect(checkAccount).not.toHaveBeenCalled();
  });
});
