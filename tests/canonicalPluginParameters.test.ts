import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: { userId: 'u1' } }));
vi.mock('../src/utils/pluginSettings', () => ({ isPluginSettingsHolder: () => false }));

import { setCanonicalPluginParameter, getCanonicalPluginAdapters } from '../src/plugins/canonicalPluginParameters';
import { MasterPluginAdapter } from '../src/plugins/adapters/MasterPluginAdapter';

function ceilingOut(a: MasterPluginAdapter): number {
  // Ceiling ist dBTP: der Einschaltsprung hat einen echten Zwischenwert-Überschwinger,
  // daher nach abgeklungenem Release messen.
  const x = new Float32Array(24000).fill(0.9);
  a.process({ channels: [x], sampleRate: 48000, timestamp: 0, frameCount: x.length });
  return x[23000];
}

describe('setCanonicalPluginParameter (masterMONK)', () => {
  it('Halter: Ceiling erreicht den Adapter und wirkt im Block', () => {
    const a = new MasterPluginAdapter();
    a.setState('PRO');
    const ok = setCanonicalPluginParameter('master', { name: 'limiter_threshold', value: -6 }, () => true, a);
    expect(ok).toBe(true);
    expect(a.snapshot().parameters.limiter_threshold).toBe(-6);
    const out = ceilingOut(a);
    expect(out).toBeLessThanOrEqual(Math.pow(10, -6 / 20));
    expect(out).toBeGreaterThan(Math.pow(10, -6.1 / 20));
  });

  it('Nicht-Halter: kein Schreibzugriff', () => {
    const a = new MasterPluginAdapter();
    expect(setCanonicalPluginParameter('master', { name: 'strength', value: 10 }, () => false, a)).toBe(false);
    expect(a.snapshot().parameters.strength).toBeUndefined();
  });

  it('Halterwechsel nach Bindung: Adapter verwirft weitere Writes (isLockedByOther)', () => {
    const a = new MasterPluginAdapter();
    let holder = true;
    setCanonicalPluginParameter('master', { name: 'strength', value: 40 }, () => holder, a);
    holder = false;
    a.setParameter({ name: 'strength', value: 90 });
    expect(a.snapshot().parameters.strength).toBe(40);
  });

  it('Standardpfad nutzt die App-Instanz und den zentralen Holder-Check', () => {
    expect(setCanonicalPluginParameter('master', { name: 'strength', value: 50 })).toBe(false);
    expect(getCanonicalPluginAdapters().master.snapshot().parameters.strength).toBeUndefined();
  });
});
