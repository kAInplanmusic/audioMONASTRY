/**
 * Anmeldung am App-Server: der Server bestimmt die Nutzerkennung aus dem
 * sub-Claim des Session-Cookies und muss sie dem Browser VOR dem Lock-Sync
 * mitteilen. Sonst haelt der Browser seine eigenen Plugins fuer fremd
 * (live 2026-12-13).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { createSessionRuntime } from '../server/sessionRuntime';
import { createRealtimeHub, type RealtimeHub } from '../server/realtime';
import { looksLikeStudioSession, signStudioSession, verifyStudioSession } from '../src/core/session/studioSession';

const SECRET = 'identity-secret-0123456789abcdef';

describe('session-identity aus dem Session-Token', () => {
  let server: http.Server;
  let hub: RealtimeHub;
  let baseUrl: string;
  const clients: ClientSocket[] = [];

  beforeEach(async () => {
    delete process.env.REDIS_URL;
    server = http.createServer();
    const runtime = createSessionRuntime({ log: () => { /* silent */ } });
    hub = await createRealtimeHub(server, {
      sessionRuntime: runtime,
      addServerAudit: () => { /* silent */ },
      resolveSessionMainOutUserId: () => runtime.session.lockOwner('mixer') ?? '',
      pluginLockTtlMs: 60_000,
      studioTokenMissing: false,
      studioAuthOpen: false,
      studioAccessToken: 'master-token-not-used-here-000000',
      studioSessionSecret: SECRET,
      safeTokenEqual: (a, b) => a === b,
      looksLikeStudioSession,
      verifyStudioSession,
      log: () => { /* silent */ },
      warn: () => { /* silent */ },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  afterEach(async () => {
    for (const c of clients.splice(0)) c.disconnect();
    await new Promise<void>((resolve) => hub?.io?.close?.(() => resolve()) ?? resolve());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('meldet die Server-Kennung vor dem Lock-Sync, nicht die selbst gewaehlte', async () => {
    const token = await signStudioSession(SECRET, { ttlS: 600, sub: 'abc123def456' });
    const socket = ioClient(baseUrl, {
      path: '/webrtc-signaling/',
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: { cookie: `studio=${encodeURIComponent(token)}` },
    });
    clients.push(socket);
    const order: string[] = [];
    let identity = '';
    socket.on('session-identity', (d: { userId: string }) => { identity = d.userId; order.push('identity'); });
    socket.on('plugin-locks-sync', () => order.push('locks'));
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    socket.emit('join-session', { userId: 'user-selbstgewaehlt', mode: 'member' });
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !order.includes('locks')) await new Promise((r) => setTimeout(r, 15));
    expect(identity).toBe('abc123def456');
    expect(order.indexOf('identity')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('identity')).toBeLessThan(order.indexOf('locks'));
  });
});
