import { describe, expect, it, vi } from 'vitest';
import { createVisPodClient } from '../src/visuals/visPodClient';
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
    expect(c.pushFeatures(IDLE_AUDIO_FEATURES)).toBe(false); // in flight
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
