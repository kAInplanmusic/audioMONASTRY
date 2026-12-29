import { describe, expect, it, vi } from 'vitest';
import { createVisPodClient, transportPhases } from '../src/visuals/visPodClient';
import { IDLE_AUDIO_FEATURES } from '../src/core/visual/types';

describe('visPodClient', () => {
  it('falls back to browser when the app says the pod is not ready (never throws)', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 503 })) as unknown as typeof fetch;
    const c = createVisPodClient({ fetchImpl });
    expect(await c.start()).toBe(false);
    expect(c.active).toBe(false);
    const throwing = createVisPodClient({ fetchImpl: (async () => { throw new Error('net'); }) as unknown as typeof fetch });
    expect(await throwing.start()).toBe(false);
  });

  it('talks only to /api/visual/pod and throttles features to 30 Hz without parallel posts', async () => {
    let t = 0;
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => { urls.push(url); return new Response('{}'); }) as unknown as typeof fetch;
    const c = createVisPodClient({ fetchImpl, now: () => t });
    expect(await c.start()).toBe(true);
    expect(c.pushFeatures(IDLE_AUDIO_FEATURES)).toBe(true);
    expect(c.pushFeatures(IDLE_AUDIO_FEATURES)).toBe(false); // gleicher Zeitpunkt, < 33 ms
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    t = 10;
    expect(c.pushFeatures(IDLE_AUDIO_FEATURES)).toBe(false); // < 33 ms
    t = 40;
    expect(c.pushFeatures(IDLE_AUDIO_FEATURES)).toBe(true);
    await c.stop();
    expect(c.pushFeatures(IDLE_AUDIO_FEATURES)).toBe(false);
    expect(urls.every((u) => u.startsWith('/api/visual/pod/'))).toBe(true);
    expect(urls).toContain('/api/visual/pod/stop');
  });

  it('Pod fällt mitten in der Show aus: genau eine Meldung, dann Browser-Betrieb', async () => {
    let t = 0, outcome: string | null = 'sent';
    const onLost = vi.fn();
    const fetchImpl = vi.fn(async (url: string) => {
      if (!url.endsWith('/features')) return new Response('{}');
      if (outcome === null) throw new Error('net');
      return new Response(JSON.stringify({ ok: outcome === 'sent', outcome }), { status: 202 });
    }) as unknown as typeof fetch;
    const c = createVisPodClient({ fetchImpl, now: () => t, onLost });
    await c.start();
    const push = async () => { t += 100; const sent = c.pushFeatures(IDLE_AUDIO_FEATURES); await new Promise((r) => setTimeout(r, 0)); return sent; };
    // Volle Leitung oder ein Netzruckler ist kein Ausfall.
    for (const state of ['sent', 'dropped', null]) { outcome = state; expect(await push()).toBe(true); }
    expect(onLost).not.toHaveBeenCalled();
    outcome = 'inactive';
    await push();
    expect(c.active).toBe(false);
    expect(await push()).toBe(false);
    expect(onLost).toHaveBeenCalledOnce();
  });

  it('Regie-Look: nach dem Start nachgereicht, nur Änderungen, der jüngste Stand gewinnt; Regie aus gibt den Pod frei', async () => {
    const sent: Array<[string, unknown]> = [];
    let gate: Promise<void> | null = null;
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/control/')) { sent.push([url.split('/').at(-1)!, JSON.parse(String(init?.body))]); if (gate) await gate; }
      return new Response('{}');
    }) as unknown as typeof fetch;
    const settle = () => new Promise((r) => setTimeout(r, 0));
    const look = { effects: [{ id: 'bloom', amount: 0.5 }], maxEffects: 1, presetId: 'psy', mood: null, energy: null, fadeS: 2, minDwellS: 8 };
    const c = createVisPodClient({ fetchImpl });
    c.setLook(null); // Regie lief nie: nichts anfassen
    await c.start();
    await settle();
    expect(sent).toEqual([]);
    await c.stop();
    c.setLook(look); // ohne Pod nur gemerkt
    expect(sent).toEqual([]);
    await c.start();
    await settle();
    expect(sent).toEqual([['look', { presetId: 'psy', show: { minDwellS: 8, fadeS: 2 } }], ['effects', { effects: look.effects }]]);
    sent.length = 0;
    let open: () => void = () => {};
    gate = new Promise((r) => { open = r; });
    c.setLook({ ...look, presetId: 'noir' });
    c.setLook({ ...look, presetId: 'plasma' });
    c.setLook({ ...look, presetId: 'inferno' });
    gate = null;
    open();
    await settle(); await settle();
    expect(sent.map(([, b]) => (b as { presetId: string }).presetId)).toEqual(['noir', 'inferno']);
    sent.length = 0;
    c.setLook(null);
    await settle(); await settle();
    expect(sent).toEqual([['look', { presetId: null }], ['effects', { effects: 'auto', transient: true }]]);
  });

  it('stop during pending start wins', async () => {
    let resolve: (r: Response) => void = () => {};
    const fetchImpl = vi.fn((url: string) => url.endsWith('/start') ? new Promise<Response>((r) => { resolve = r; }) : Promise.resolve(new Response('{}'))) as unknown as typeof fetch;
    const c = createVisPodClient({ fetchImpl });
    const p = c.start();
    await c.stop();
    resolve(new Response('{}'));
    expect(await p).toBe(false);
    expect(c.active).toBe(false);
  });
});

describe('transportPhases', () => {
  it('leitet Schlag- und Taktposition aus der Transport-Uhr ab', () => {
    // 120 BPM: 1 Schlag = 0,5 s. 1,25 s = 2,5 Schläge -> beat 0.5, bar (4/4) 2.5/4.
    expect(transportPhases({ bpm: 120, timeSig: '4/4', segmentSeconds: 1.25 })).toEqual({ beatPhase: 0.5, barPhase: 0.625 });
    // 6/8 = 3 Viertel je Takt.
    expect(transportPhases({ bpm: 120, timeSig: '6/8', segmentSeconds: 1.5 })?.barPhase).toBe(0);
    expect(transportPhases({ bpm: 0, segmentSeconds: 1 })).toBeNull();
  });
});
