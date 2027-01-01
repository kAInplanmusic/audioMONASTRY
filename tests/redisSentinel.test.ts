import { describe, expect, it } from 'vitest';
import {
  parseSentinelHosts,
  sentinelConfigFromEnv,
  masterUrl,
  resolveMaster,
  resolveRedisUrl,
} from '../server/redisSentinel';

describe('redisSentinel', () => {
  it('parst Hosts mit und ohne Port', () => {
    expect(parseSentinelHosts('a:26379,b,c:26380')).toEqual([
      { host: 'a', port: 26379 },
      { host: 'b', port: 26379 },
      { host: 'c', port: 26380 },
    ]);
    expect(parseSentinelHosts('')).toEqual([]);
    expect(parseSentinelHosts(undefined)).toEqual([]);
  });

  it('liest Config aus Env', () => {
    expect(sentinelConfigFromEnv({})).toBeNull();
    const cfg = sentinelConfigFromEnv({
      REDIS_SENTINEL_HOSTS: 's1:26379,s2',
      REDIS_SENTINEL_MASTER: 'audio',
      REDIS_PASSWORD: 'secret',
    });
    expect(cfg).toEqual({
      sentinels: [{ host: 's1', port: 26379 }, { host: 's2', port: 26379 }],
      masterName: 'audio',
      password: 'secret',
    });
  });

  it('baut Master-URL mit und ohne Passwort', () => {
    expect(masterUrl('10.0.0.1', 6379)).toBe('redis://10.0.0.1:6379');
    expect(masterUrl('10.0.0.1', 6379, 'p@ss')).toBe('redis://:p%40ss@10.0.0.1:6379');
  });

  it('nimmt den ersten erreichbaren Sentinel', async () => {
    const cfg = {
      sentinels: [{ host: 'down', port: 26379 }, { host: 'up', port: 26379 }],
      masterName: 'mymaster',
    };
    const resolved = await resolveMaster(cfg, {
      querySentinel: async (ep) => {
        if (ep.host === 'down') throw new Error('timeout');
        return ['10.1.0.5', 6379];
      },
    });
    expect(resolved.host).toBe('10.1.0.5');
    expect(resolved.port).toBe(6379);
    expect(resolved.url).toBe('redis://10.1.0.5:6379');
    expect(resolved.via.host).toBe('up');
  });

  it('wirft, wenn kein Sentinel den Master kennt', async () => {
    await expect(resolveMaster(
      { sentinels: [{ host: 'a', port: 26379 }], masterName: 'm' },
      { querySentinel: async () => { throw new Error('no'); } },
    )).rejects.toThrow(/kein Master/);
  });

  it('resolveRedisUrl: Sentinel vor Direct, sonst REDIS_URL, sonst null', async () => {
    const viaSentinel = await resolveRedisUrl(
      { REDIS_SENTINEL_HOSTS: 's:26379', REDIS_SENTINEL_MASTER: 'm', REDIS_URL: 'redis://old:6379' },
      { querySentinel: async () => ['10.0.0.9', 6379] },
    );
    expect(viaSentinel?.source).toBe('sentinel');
    expect(viaSentinel?.url).toBe('redis://10.0.0.9:6379');

    const direct = await resolveRedisUrl({ REDIS_URL: 'redis://direct:6379' });
    expect(direct).toEqual({ url: 'redis://direct:6379', source: 'direct' });

    expect(await resolveRedisUrl({})).toBeNull();
  });
});

import { createReconnectableClient } from '../server/redisSentinel';

describe('reconnectable client', () => {
  it('wechselt bei refresh auf neue Master-URL', async () => {
    const urls: string[] = [];
    let master = '10.0.0.1';
    const handle = createReconnectableClient({
      env: { REDIS_SENTINEL_HOSTS: 's:26379', REDIS_SENTINEL_MASTER: 'm' },
      cooldownMs: 0,
      resolve: async () => ({ url: `redis://${master}:6379`, source: 'sentinel', master: 'm' }),
      createClient: async (url) => {
        urls.push(url);
        return {
          ping: async () => 'PONG',
          connect: async () => {},
          get: async () => 'ok',
          quit: async () => {},
        };
      },
    });
    expect(await handle.refresh()).toBe(true);
    expect(handle.currentUrl()).toBe('redis://10.0.0.1:6379');
    await handle.client.ping?.();

    master = '10.0.0.2';
    expect(await handle.refresh()).toBe(true);
    expect(handle.currentUrl()).toBe('redis://10.0.0.2:6379');
    expect(urls).toEqual(['redis://10.0.0.1:6379', 'redis://10.0.0.2:6379']);
    await handle.close();
  });

  it('wirft am Proxy, wenn kein Client verbunden ist', async () => {
    const handle = createReconnectableClient({
      env: {},
      cooldownMs: 0,
      resolve: async () => null,
    });
    await expect(handle.client.get?.('k')).rejects.toThrow(/disconnected/);
  });
});
