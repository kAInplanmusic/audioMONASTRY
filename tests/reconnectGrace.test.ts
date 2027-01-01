/**
 * Verbindungsabriss des DJs (WLAN-Aussetzer, App-Wechsel am iPhone): er behält den Mixer eine kurze Frist;
 * erst danach, oder wenn er selbst geht, bekommt ihn der Nächste (Betreiber-Testlauf 2026-12-23).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { createSessionRuntime } from '../server/sessionRuntime';
import { createRealtimeHub, type RealtimeHub } from '../server/realtime';
import { looksLikeStudioSession, signStudioSession, verifyStudioSession } from '../src/core/session/studioSession';

const SECRET = 'identity-secret-0123456789abcdef';


describe('Nachfrist für den Mixer-Halter', () => {
  let server: http.Server;
  let hub: RealtimeHub;
  let baseUrl: string;
  let runtime: ReturnType<typeof createSessionRuntime>;
  const clients: ClientSocket[] = [];
  let switched = 0;

  beforeEach(async () => {
    delete process.env.REDIS_URL;
    switched = 0;
    server = http.createServer();
    runtime = createSessionRuntime({ log: () => { /* silent */ } });
    hub = await createRealtimeHub(server, {
      sessionRuntime: runtime,
      addServerAudit: () => { /* silent */ },
      resolveSessionMainOutUserId: () => runtime.session.lockOwner('mixer') ?? '',
      pluginLockTtlMs: 60_000,
      reconnectGraceMs: 400,
      onVisualsSwitch: () => { switched += 1; },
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

  const join = async (sub: string): Promise<ClientSocket> => {
    const token = await signStudioSession(SECRET, { ttlS: 600, sub });
    const socket = ioClient(baseUrl, { path: '/webrtc-signaling/', transports: ['websocket'], forceNew: true, reconnection: false, extraHeaders: { cookie: `studio=${encodeURIComponent(token)}` } });
    clients.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.on('session-members', () => resolve());
      socket.on('connect_error', reject);
      socket.on('connect', () => socket.emit('join-session', { userId: 'egal' }));
    });
    return socket;
  };
  const holder = () => runtime.session.lockOwner('mixer');
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Leitung weg, ohne sich abzumelden. */
  const cut = (s: ClientSocket) => (s.io.engine as unknown as { transport: { ws: { terminate: () => void } } }).transport.ws.terminate();

  it('hält den Mixer bei kurzem Abriss und nach der Rückkehr', async () => {
    const dj = await join('dj0000000001');
    await join('gast00000002');
    expect(holder()).toBe('dj0000000001');
    cut(dj);
    await wait(150);
    expect(holder()).toBe('dj0000000001');
    await join('gast00000003');
    expect(holder()).toBe('dj0000000001');
    await join('dj0000000001');
    await wait(500);
    expect(holder()).toBe('dj0000000001');
  });

  it('gibt ihn nach der Frist an den Nächsten', async () => {
    const dj = await join('dj0000000001');
    await join('gast00000002');
    cut(dj);
    await wait(700);
    expect(holder()).toBe('gast00000002');
  });

  it('gibt ihn sofort weiter, wenn der DJ selbst geht', async () => {
    const dj = await join('dj0000000001');
    await join('gast00000002');
    dj.disconnect();
    await wait(150);
    expect(holder()).toBe('gast00000002');
  });

  it('lässt im leeren Studio den Nächsten sofort ran', async () => {
    const dj = await join('dj0000000001');
    cut(dj);
    await wait(100);
    await join('gast00000002');
    await wait(100);
    expect(holder()).toBe('gast00000002');
  });

  it('hält auch nach dem Schließen der Seite kurz (Neuladen) und gibt dann frei', async () => {
    const dj = await join('dj0000000001');
    await join('gast00000002');
    dj.emit('leaving');
    await wait(50);
    cut(dj);
    await wait(150);
    expect(holder()).toBe('dj0000000001');
    await wait(500);
    expect(holder()).toBe('gast00000002');
  });

  it('hält eine KI-Delegation über denselben kurzen Abriss und widerruft sie nach der Frist', async () => {
    const dj = await join('dj0000000001');
    const guest = await join('gast00000002');
    guest.emit('plugin-lock', { pluginId: 'effect' });
    await wait(80);
    const grant = await new Promise<{ ok: boolean }>((resolve) => guest.emit('plugin-delegation-request', { action: 'start', pluginId: 'effect' }, resolve));
    expect(grant.ok).toBe(true);
    cut(guest);
    await wait(150);
    expect(runtime.delegations.get('effect')?.delegatedBy).toBe('gast00000002');
    const back = await join('gast00000002');
    await wait(500);
    expect(runtime.delegations.get('effect')?.delegatedBy).toBe('gast00000002');
    cut(back);
    await wait(700);
    expect(runtime.delegations.get('effect')).toBeNull();
    expect(dj.connected).toBe(true);
  });

  it('schaltet ein Plugin nur für seinen Halter, Aus und Freigeben direkt nacheinander zählt', async () => {
    await join('dj0000000001');
    const guest = await join('gast00000002');
    const denied = new Promise<{ reason?: string }>((resolve) => guest.once('rbac-denied', resolve));
    guest.emit('plugin-state', { pluginId: 'effect', state: 'PRO' });
    expect((await denied).reason).toBe('not held');
    expect(runtime.session.snapshot().modules.effect?.state ?? 'OFF').toBe('OFF');
    guest.emit('plugin-lock', { pluginId: 'effect' });
    await wait(80);
    guest.emit('plugin-state', { pluginId: 'effect', state: 'PRO' });
    await wait(80);
    expect(runtime.session.snapshot().modules.effect?.state).toBe('PRO');
    // State-Machine: erst State auf OFF setzen, bestaetigen warten, dann unlock
    guest.emit('plugin-state', { pluginId: 'effect', state: 'OFF' });
    await wait(80);
    expect(runtime.session.snapshot().modules.effect?.state).toBe('OFF');
    guest.emit('plugin-unlock', { pluginId: 'effect' });
    await wait(120);
    expect(runtime.session.snapshot().modules.effect?.state).toBe('OFF');
    expect(runtime.session.lockOwner('effect')).toBeNull();
  });

  it('nimmt den Visuals-Schalter nur vom Mixer-Halter an', async () => {
    const dj = await join('dj0000000001');
    const guest = await join('gast00000002');
    const refused = new Promise<{ reason?: string }>((resolve) => guest.once('store-rejected', resolve));
    guest.emit('store-set', { key: 'am.visuals.on', value: 'true' });
    expect((await refused).reason).toBe('mixer-holder-only');
    expect(runtime.session.storeGet('am.visuals.on')).toBeNull();
    dj.emit('store-set', { key: 'am.visuals.on', value: 'true' });
    await wait(80);
    expect(runtime.session.storeGet('am.visuals.on')).toBe('true');
    expect(switched).toBe(1);
    guest.emit('store-remove', { key: 'am.visuals.on' });
    await wait(80);
    expect(runtime.session.storeGet('am.visuals.on')).toBe('true');
  });

  it('nimmt den Regie-Schalter der Visuals nur vom Mixer-Halter an, ohne die Visuals zu schalten', async () => {
    const dj = await join('dj0000000001');
    const guest = await join('gast00000002');
    const before = switched;
    const refused = new Promise<{ key?: string; reason?: string }>((resolve) => guest.once('store-rejected', resolve));
    guest.emit('store-set', { key: 'am.visuals.direction', value: '{"enabled":false}' });
    expect(await refused).toEqual({ key: 'am.visuals.direction', reason: 'mixer-holder-only' });
    expect(runtime.session.storeGet('am.visuals.direction')).toBeNull();
    const told = new Promise<{ key?: string; value?: string }>((resolve) => guest.once('store-update', resolve));
    dj.emit('store-set', { key: 'am.visuals.direction', value: '{"enabled":false}' });
    expect(await told).toEqual({ key: 'am.visuals.direction', value: '{"enabled":false}' });
    guest.emit('store-remove', { key: 'am.visuals.direction' });
    await wait(80);
    expect(runtime.session.storeGet('am.visuals.direction')).toBe('{"enabled":false}');
    expect(switched).toBe(before);
  });
});
