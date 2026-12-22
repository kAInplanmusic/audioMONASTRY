// @vitest-environment node
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it } from 'vitest';
import { __resetFleetWorkerAuth, checkFleetWorkerReport } from '../server/fleetWorkerAuth';

const SECRET = 'w'.repeat(40);
const NOW = 1_800_000_000_000;
const signed = (credit: string, at = NOW, secret = SECRET) => ({
  'x-fleet-worker-timestamp': String(at),
  'x-fleet-worker-signature': createHmac('sha256', secret).update(`${at}|${credit}`).digest('hex'),
});
beforeEach(() => __resetFleetWorkerAuth());

describe('Worker-Berechtigung für /api/ai/fleet/worker-report', () => {
  it('ist fail-closed, wenn kein oder ein zu kurzes Geheimnis gesetzt ist', () => {
    expect(checkFleetWorkerReport(signed('5'), '5', undefined, NOW)).toMatchObject({ ok: false, status: 503 });
    expect(checkFleetWorkerReport(signed('5', NOW, 'short'), '5', 'short', NOW)).toMatchObject({ ok: false, status: 503 });
  });
  it('weist fehlende und falsche Signaturen ab, auch das alte Geheimnis im Klartext', () => {
    for (const headers of [undefined, {}, { 'x-fleet-worker-secret': SECRET }, signed('5', NOW, 'x'.repeat(40)),
      { ...signed('5'), 'x-fleet-worker-signature': 'zz' }]) {
      expect(checkFleetWorkerReport(headers, '5', SECRET, NOW)).toMatchObject({ ok: false, status: 401 });
    }
  });
  it('bindet den gemeldeten Betrag an die Signatur', () => {
    expect(checkFleetWorkerReport(signed('0.5'), '500', SECRET, NOW)).toMatchObject({ ok: false, status: 401 });
    expect(checkFleetWorkerReport(signed('0.5'), '0.5', SECRET, NOW)).toEqual({ ok: true });
  });
  it('lehnt Wiederholung, ältere und veraltete Berichte ab', () => {
    const report = signed('5');
    expect(checkFleetWorkerReport(report, '5', SECRET, NOW)).toEqual({ ok: true });
    expect(checkFleetWorkerReport(report, '5', SECRET, NOW + 1000)).toMatchObject({ ok: false, status: 401 });
    expect(checkFleetWorkerReport(signed('5', NOW - 1), '5', SECRET, NOW)).toMatchObject({ ok: false, status: 401 });
    for (const at of [NOW + 60_000 - 30_001, NOW + 60_000 + 30_001]) {
      expect(checkFleetWorkerReport(signed('5', at), '5', SECRET, NOW + 60_000)).toMatchObject({ ok: false, status: 401 });
    }
    expect(checkFleetWorkerReport(signed('5', NOW + 60_000), '5', SECRET, NOW + 60_000)).toEqual({ ok: true });
  });
  it('die Route prüft die Signatur vor dem Bericht', () => {
    const src = readFileSync('server/routes/aiRoutes.ts', 'utf8');
    const route = src.slice(src.indexOf("'/api/ai/fleet/worker-report'"));
    expect(route.indexOf('checkFleetWorkerReport')).toBeGreaterThan(-1);
    expect(route.indexOf('checkFleetWorkerReport')).toBeLessThan(route.indexOf('noteWorkerCredit'));
  });
});
