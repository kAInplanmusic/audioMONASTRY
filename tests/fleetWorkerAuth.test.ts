// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkFleetWorkerSecret } from '../server/fleetWorkerAuth';

const SECRET = 'w'.repeat(40);

describe('Worker-Berechtigung für /api/ai/fleet/worker-report', () => {
  it('ist fail-closed, wenn kein oder ein zu kurzes Geheimnis gesetzt ist', () => {
    expect(checkFleetWorkerSecret(SECRET, undefined)).toMatchObject({ ok: false, status: 503 });
    expect(checkFleetWorkerSecret('short', 'short')).toMatchObject({ ok: false, status: 503 });
  });
  it('weist fehlenden, falschen oder nur den Studio-Token ab', () => {
    expect(checkFleetWorkerSecret(undefined, SECRET)).toMatchObject({ ok: false, status: 401 });
    expect(checkFleetWorkerSecret('studio-token', SECRET)).toMatchObject({ ok: false, status: 401 });
    expect(checkFleetWorkerSecret(`${SECRET}x`, SECRET)).toMatchObject({ ok: false, status: 401 });
  });
  it('akzeptiert genau das Worker-Geheimnis (auch als Header-Array)', () => {
    expect(checkFleetWorkerSecret(SECRET, SECRET)).toEqual({ ok: true });
    expect(checkFleetWorkerSecret([SECRET], SECRET)).toEqual({ ok: true });
  });
  it('die Route prüft das Geheimnis vor dem Bericht', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync('server/routes/aiRoutes.ts', 'utf8');
    const route = src.slice(src.indexOf("'/api/ai/fleet/worker-report'"));
    expect(route.indexOf('checkFleetWorkerSecret')).toBeGreaterThan(-1);
    expect(route.indexOf('checkFleetWorkerSecret')).toBeLessThan(route.indexOf('noteWorkerCredit'));
  });
});
