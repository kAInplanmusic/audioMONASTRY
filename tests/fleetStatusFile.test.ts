/**
 * TODO.md Abschnitt 4, 0.7: `deploy/gpu/fleet-status.json` ist der Status je
 * Rolle (Rolle, Kriterium, Ergebnis, Datum, Beleg) und bleibt mit
 * `deploy/gpu/pod-fleet.json` konsistent.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const fleet = JSON.parse(readFileSync('deploy/gpu/pod-fleet.json', 'utf8'));
const status = JSON.parse(readFileSync('deploy/gpu/fleet-status.json', 'utf8'));
const LADDER = ['PLANNED', 'BUILD_READY', 'GPU_VERIFIED', 'APP_CONNECTED', 'PRODUCTION_READY'];

describe('fleet-status.json', () => {
  it('hat genau die Rollen aus pod-fleet.json, je einmal', () => {
    const fleetRoles = [...fleet.pods.map((p: { role: string }) => p.role), fleet.visPod.role].sort();
    const statusRoles = status.roles.map((r: { role: string }) => r.role);
    expect(new Set(statusRoles).size).toBe(statusRoles.length);
    expect([...statusRoles].sort()).toEqual(fleetRoles);
  });

  it('jede Prüfung hat Kriterium, Ergebnis, Datum und Beleg', () => {
    expect(status.statusLadder).toEqual(LADDER);
    for (const role of status.roles) {
      expect(LADDER, role.role).toContain(role.status);
      expect(role.checks.length, role.role).toBeGreaterThan(0);
      for (const check of role.checks) {
        expect(typeof check.criterion).toBe('string');
        expect(check.criterion.length).toBeGreaterThan(0);
        expect(['erreicht', 'nicht erreicht']).toContain(check.result);
        expect(check.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(typeof check.evidence).toBe('string');
        expect(check.evidence.length).toBeGreaterThan(0);
      }
    }
  });

  it('Status folgt aus den Prüfungen (keine Stufe ohne Beleg)', () => {
    for (const role of status.roles) {
      const reached = (stage: string) => role.checks.some((c: { criterion: string; result: string }) => c.criterion.startsWith(stage) && c.result === 'erreicht');
      const idx = LADDER.indexOf(role.status);
      for (const stage of LADDER.slice(1, idx + 1)) expect(reached(stage), `${role.role}: ${stage}`).toBe(true);
      for (const stage of LADDER.slice(idx + 1)) expect(reached(stage), `${role.role}: ${stage}`).toBe(false);
    }
  });

  it('ehrlicher Ist-Stand (Mieten 2026-12-26): alle 8 GPU_VERIFIED, 6 APP_CONNECTED, keine PRODUCTION_READY', () => {
    const at = (stage: string) => status.roles.filter((r: { status: string }) => r.status === stage).map((r: { role: string }) => r.role).sort();
    expect(status.roles).toHaveLength(8);
    expect(at('GPU_VERIFIED')).toEqual(['song', 'voice']);
    expect(at('APP_CONNECTED')).toHaveLength(6);
    expect(at('PRODUCTION_READY')).toEqual([]);
  });
});
