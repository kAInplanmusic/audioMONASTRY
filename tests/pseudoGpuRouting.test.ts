/**
 * AUDIT-2026-12-02 · Pseudo-GPU ("AI simulation") vs. Vast-Flotte ("AI on")
 * =========================================================================
 * Befund: `PseudoGpuProvider.available` war vertauscht (`!isPseudoGpuFallback()`).
 * Im Modus "AI on" stand er als erster Kandidat vor der Vast-Flotte und
 * beantwortete Auftraege mit Platzhaltern; im Simulationsmodus war er aus.
 * Sichtbar wurde das im roten FLEET-P1-009-Test (LEGO erreichte den Pod nie).
 *
 * Vertrag:
 *   - "AI on" (on-no-visuals/on-with-visuals): Vast-Rollen sind Kandidaten,
 *     der Pseudo-GPU-Provider nicht.
 *   - "AI simulation" (pseudo-gpu): Pseudo-GPU ist Kandidat, Vast-Rollen nicht.
 *   - Der lokale deterministische Provider bleibt in beiden Modi letzter Rueckfall.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __resetAiGate, setAiOperatingMode } from '../src/core/ai/aiGate';
import { POD_ROLE_IDS } from '../src/core/ai/orchestrator/podRouting';
import { ProviderRouter } from '../src/core/ai/orchestrator/providerRouter';

const envKey = (prefix: string, role: string) => `${prefix}${role.toUpperCase().replace(/-/g, '_')}`;
const KEYS = [
  'AI_FLEET_MODE', 'AI_POD_TOKEN', 'AI_MODE', 'AI_OPERATING_MODE',
  ...POD_ROLE_IDS.flatMap((r) => [envKey('VAST_POD_ID_', r), envKey('VAST_POD_URL_', r)]),
];

beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  __resetAiGate();
  process.env.AI_FLEET_MODE = 'pods';
  process.env.AI_POD_TOKEN = 'q'.repeat(40); // podToken() verlangt >= 32 Zeichen
  for (const r of POD_ROLE_IDS) {
    process.env[envKey('VAST_POD_ID_', r)] = `${r.replace(/-/g, '')}pod1`;
    process.env[envKey('VAST_POD_URL_', r)] = `https://${r.replace(/-/g, '')}pod1.example`;
  }
});

afterEach(() => {
  for (const k of KEYS) delete process.env[k];
  __resetAiGate();
});

describe('Pseudo-GPU nur im Simulationsmodus', () => {
  it('"AI on": Song geht an die Vast-Flotte, nicht an den Pseudo-GPU-Provider', () => {
    setAiOperatingMode('on-no-visuals', { source: 'test' });
    const ids = new ProviderRouter().candidates('song').map((p) => p.id);
    expect(ids).not.toContain('pseudoGpu');
    expect(ids.some((id) => id.startsWith('vast-'))).toBe(true);
    expect(ids).not.toContain('local');
  });

  it('"AI simulation": Pseudo-GPU uebernimmt, Vast-Rollen sind aus', () => {
    setAiOperatingMode('pseudo-gpu', { source: 'test' });
    const ids = new ProviderRouter().candidates('song').map((p) => p.id);
    expect(ids[0]).toBe('pseudoGpu');
    expect(ids.some((id) => id.startsWith('vast-'))).toBe(false);
  });

  it('AI_MODE=pseudo-gpu aus der Umgebung wirkt wie die Laufzeit-Umschaltung', () => {
    process.env.AI_MODE = 'pseudo-gpu';
    __resetAiGate();
    expect(new ProviderRouter().candidates('tts').map((p) => p.id)[0]).toBe('pseudoGpu');
  });
});
