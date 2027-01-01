import { describe, expect, it } from 'vitest';
import {
  parseSentinelHosts,
  sentinelConfigFromEnv,
  masterUrl,
  resolveMaster,
  resolveRedisUrl,
  quorumOf,
  assertMasterRole,
  parseSwitchMaster,
  acceptSwitchVote,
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
      sentinelPassword: undefined,
      tls: false,
      tlsCaFile: undefined,
    });
  });

  it('baut Master-URL mit und ohne Passwort', () => {
    expect(masterUrl('10.0.0.1', 6379)).toBe('redis://10.0.0.1:6379');
    expect(masterUrl('10.0.0.1', 6379, 'p@ss')).toBe('redis://:p%40ss@10.0.0.1:6379');
  });

  it('akzeptiert den Master nur mit Quorum', async () => {
    const cfg = {
      sentinels: [
        { host: 's1', port: 26379 },
        { host: 's2', port: 26379 },
        { host: 's3', port: 26379 },
      ],
      masterName: 'mymaster',
    };
    const resolved = await resolveMaster(cfg, {
      querySentinel: async (ep) => {
        if (ep.host === 's3') return ['10.9.9.9', 6379];
        return ['10.1.0.5', 6379];
      },
    });
    expect(resolved.host).toBe('10.1.0.5');
    expect(resolved.votes).toBe(2);
    expect(resolved.quorum).toBe(2);
  });

  it('lehnt einen Master ohne Mehrheit ab', async () => {
    await expect(resolveMaster(
      {
        sentinels: [
          { host: 's1', port: 26379 },
          { host: 's2', port: 26379 },
          { host: 's3', port: 26379 },
        ],
        masterName: 'm',
      },
      {
        querySentinel: async (ep) => {
          if (ep.host === 's1') return ['10.0.0.1', 6379];
          if (ep.host === 's2') return ['10.0.0.2', 6379];
          throw new Error('down');
        },
      },
    )).rejects.toThrow(/kein Quorum/);
  });

  it('Quorum: 1→1, 3→2, 5→3', () => {
    expect(quorumOf(1)).toBe(1);
    expect(quorumOf(2)).toBe(2);
    expect(quorumOf(3)).toBe(2);
    expect(quorumOf(5)).toBe(3);
  });

  it('Failover-Stimme braucht Quorum', () => {
    const votes = new Map<string, Set<string>>();
    expect(acceptSwitchVote(votes, 's1', { host: '10.0.0.2', port: 6379 }, 2)).toBeNull();
    const accepted = acceptSwitchVote(votes, 's2', { host: '10.0.0.2', port: 6379 }, 2);
    expect(accepted).toEqual({ host: '10.0.0.2', port: 6379, votes: 2 });
    // Abweichende Stimme zählt nicht für die andere Adresse.
    const split = new Map<string, Set<string>>();
    acceptSwitchVote(split, 's1', { host: '10.0.0.1', port: 6379 }, 2);
    expect(acceptSwitchVote(split, 's2', { host: '10.0.0.9', port: 6379 }, 2)).toBeNull();
  });

  it('parst +switch-master', () => {
    expect(parseSwitchMaster('mymaster 10.0.0.1 6379 10.0.0.2 6379')).toEqual({
      name: 'mymaster', oldHost: '10.0.0.1', oldPort: 6379, newHost: '10.0.0.2', newPort: 6379,
    });
    expect(parseSwitchMaster('zu kurz')).toBeNull();
  });

  it('Role-Check akzeptiert nur role:master', async () => {
    await expect(assertMasterRole({
      sendCommand: async () => 'role:master\r\nconnected_slaves:1',
    })).resolves.toBeUndefined();
    await expect(assertMasterRole({
      sendCommand: async () => 'role:slave\r\nmaster_host:10.0.0.1',
    })).rejects.toThrow(/kein Master/);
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
