import { afterEach, describe, expect, it, vi } from 'vitest';
import { aiSwitchedOn, applyServerAiMode, requestAiSwitch } from '../src/core/ai/aiMode';
import { __resetAiGate, getAiOperatingMode } from '../src/core/ai/aiGate';

describe('KI-Schalter der Session', () => {
  afterEach(() => { __resetAiGate(); vi.unstubAllGlobals(); });

  it('übernimmt den Stand des Servers und ignoriert Unsinn', () => {
    applyServerAiMode({ mode: 'pseudo-gpu' });
    expect(getAiOperatingMode()).toBe('pseudo-gpu');
    for (const bad of [null, {}, { mode: 'quatsch' }, 'x']) applyServerAiMode(bad);
    expect(getAiOperatingMode()).toBe('pseudo-gpu');
    expect(aiSwitchedOn('pseudo-gpu')).toBe(false);
    expect(aiSwitchedOn('on-no-visuals')).toBe(true);
  });

  it('„KI aus“ fragt den lokalen Ersatz an und schaltet erst nach der Antwort', async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(getAiOperatingMode()).toBe('on-no-visuals');
      return new Response(JSON.stringify({ mode: JSON.parse(String(init.body)).mode }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    expect(await requestAiSwitch(false)).toBeNull();
    expect(getAiOperatingMode()).toBe('pseudo-gpu');
  });

  it('zeigt bei Ablehnung den Grund und lässt den Stand stehen', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'Nur der Mixer-Halter' }), { status: 403 }));
    expect(await requestAiSwitch(false)).toBe('Nur der Mixer-Halter');
    expect(getAiOperatingMode()).toBe('on-no-visuals');
    vi.stubGlobal('fetch', async () => { throw new Error('offline'); });
    expect(await requestAiSwitch(false)).toMatch(/nicht erreichbar/);
  });
});
