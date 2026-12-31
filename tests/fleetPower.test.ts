// @vitest-environment node
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAiRoutes } from '../server/routes/aiRoutes';
import { __resetFleetPower, applyFleetPowerReport, fleetPowerStatus, requestFleetPower } from '../server/fleetPower';
import { __resetFleetWorkerAuth } from '../server/fleetWorkerAuth';
import { isAppActivityRequest } from '../server/idleSignal';
import { __resetAiStartMode, noteWorkerCredit } from '../src/core/ai/orchestrator/aiStartMode';
import { getAiOperatingMode, setAiOperatingMode } from '../src/core/ai/aiGate';

const SECRET = 'w'.repeat(40);
const report = (phase: string, id: string | null, extra = {}) => JSON.stringify({ id, phase, ready: 0, total: 0, message: '', ...extra });
beforeEach(() => { vi.stubEnv('AI_FLEET_WORKER_SECRET', SECRET); vi.stubEnv('AI_FLEET_MODE', 'pods'); });
afterEach(() => { __resetFleetPower(); __resetFleetWorkerAuth(); __resetAiStartMode(); setAiOperatingMode('pseudo-gpu', { source: 'test' }); vi.unstubAllEnvs(); });

describe('Startknopf der KI-Karten', () => {
  it('ohne Meldung des Wächters wird nichts gestartet, ein Wunsch ohne Antwort verfällt', () => {
    expect(requestFleetPower('start', 0)).toMatch(/noch nicht gemeldet/);
    applyFleetPowerReport(report('off', null), 0);
    expect(requestFleetPower('start', 0)).toBeNull();
    expect(requestFleetPower('start', 1)).toMatch(/laufen schon/);
    expect(fleetPowerStatus(5 * 60_000 + 1)).toMatchObject({ phase: 'failed', message: expect.stringMatching(/nichts ausgeführt/) });
  });

  it('ein alter Bericht überschreibt keinen neuen Wunsch; die erste fertige Karte schaltet die KI einmal an', () => {
    expect(applyFleetPowerReport(report('running', null, { ready: 8, total: 8 }))).toMatchObject({ turnedOn: false });
    expect(requestFleetPower('stop')).toBeNull();
    expect(applyFleetPowerReport(report('running', null))).toMatchObject({ applied: false });
    const { id } = fleetPowerStatus();
    expect(applyFleetPowerReport(report('off', id))).toMatchObject({ applied: true, turnedOff: true });
    requestFleetPower('start');
    const step = (phase: string, ready: number) => applyFleetPowerReport(report(phase, fleetPowerStatus().id, { ready, total: 8 }));
    expect(step('starting', 0)).toMatchObject({ turnedOn: false, moreReady: false });
    expect(step('starting', 2)).toMatchObject({ turnedOn: true });
    expect(step('starting', 2)).toMatchObject({ turnedOn: false, moreReady: false }); // ein „KI aus“ dazwischen gilt
    expect(step('starting', 6)).toMatchObject({ turnedOn: false, moreReady: true });
    expect(step('running', 8)).toMatchObject({ turnedOn: false, moreReady: true });
    expect(step('off', 0)).toMatchObject({ turnedOff: true });
    expect(applyFleetPowerReport('{}').ok).toBe(false);
  });

  it('Routen: nur Mixer-Halter, nur mit Guthaben, Bericht nur mit Worker-Signatur', async () => {
    const app = express();
    app.use(express.json());
    let user = 'gast';
    app.use((req, _res, next) => { (req as unknown as { studioUser?: unknown }).studioUser = user; next(); });
    registerAiRoutes(app, { metrics: { aiRequests: 0, aiFailures: 0, aiCacheHits: 0, aiCacheMisses: 0 }, lockOwner: () => 'dj' });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ai/fleet`;
    const post = (path: string, body: unknown, headers = {}) => fetch(`${base}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    let at = Date.now();
    const signed = (payload: string) => { at += 1; return post('power-report', { payload }, {
      'x-fleet-worker-timestamp': String(at), 'x-fleet-worker-signature': createHmac('sha256', SECRET).update(`${at}|power-report|${payload}`).digest('hex') }); };
    try {
      expect((await post('power-report', { payload: report('off', null) })).status).toBe(401);
      expect((await signed(report('off', null))).status).toBe(200);
      expect((await post('power', { action: 'kaufen' })).status).toBe(422);
      expect((await post('power', { action: 'start' })).status).toBe(409); // kein Guthabenbericht
      await noteWorkerCredit(4.9);
      expect(await (await post('power', { action: 'start' })).json()).toMatchObject({ error: expect.stringMatching(/Start nicht möglich: Guthaben 4\.90/) });
      await noteWorkerCredit(8.2);
      expect(await (await post('power', { action: 'start' })).json()).toMatchObject({ phase: 'requested', action: 'start', creditUsd: 8.2, maxEurPerHour: 10 });
      const { power } = (await (await fetch(`${base}/status`)).json()) as { power: { id: string; phase: string } };
      expect(power.phase).toBe('requested');
      await signed(report('starting', power.id, { total: 8 }));
      expect(getAiOperatingMode()).toBe('pseudo-gpu');
      expect((await post('host-memory', { payload: '[]' })).status).toBe(401);
      await signed(report('starting', power.id, { ready: 1, total: 8 }));
      expect(getAiOperatingMode()).toBe('on-no-visuals');
      expect((await post('power', { action: 'stop' })).status).toBe(200);
      expect(getAiOperatingMode()).toBe('pseudo-gpu');
      expect(JSON.stringify(await (await fetch(`${base}/power`)).json())).not.toContain(power.id);
    } finally { server.close(); user = ''; }
  });

  it('Anzeige und Berichte halten die App nicht wach, der Knopf schon', () => {
    expect(isAppActivityRequest('GET', '/api/ai/fleet/power')).toBe(false);
    expect(isAppActivityRequest('POST', '/api/ai/fleet/power-report')).toBe(false);
    expect(isAppActivityRequest('POST', '/api/ai/fleet/host-memory')).toBe(false);
    expect(isAppActivityRequest('POST', '/api/ai/fleet/power')).toBe(true);
  });
});
