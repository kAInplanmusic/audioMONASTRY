/**
 * Paket H: Undo/Redo je Plugin über echtes Socket.IO (vier Nutzer). Local ephemeral HTTP server; no production
 * URLs, credentials, Redis, or RunPod requests.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as ioClient, type Socket as ClientSocket } from 'socket.io-client';
import { createSessionRuntime, type SessionRuntime } from '../server/sessionRuntime';
import { createRealtimeHub, type RealtimeHub } from '../server/realtime';

describe('Paket H — Undo/Redo je Plugin über Socket.IO', () => {
  let server: http.Server;
  let hub: RealtimeHub;
  let runtime: SessionRuntime;
  let baseUrl: string;
  const clients: ClientSocket[] = [];

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  const waitFor = async (pred: () => boolean, timeoutMs = 3_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await sleep(15);
    }
    throw new Error('Socket.IO assertion timed out');
  };

  beforeEach(async () => {
    delete process.env.REDIS_URL;
    server = http.createServer();
    runtime = createSessionRuntime({ log: () => { /* silent */ } });
    hub = await createRealtimeHub(server, {
      sessionRuntime: runtime,
      addServerAudit: () => { /* silent */ },
      resolveSessionMainOutUserId: () => runtime.session.lockOwner('mixer') ?? '',
      pluginLockTtlMs: 60_000,
      studioTokenMissing: false,
      studioAuthOpen: true,
      studioAccessToken: '',
      studioSessionSecret: '',
      safeTokenEqual: (a, b) => a === b,
      looksLikeStudioSession: () => false,
      verifyStudioSession: async () => false,
      log: () => { /* silent */ },
      warn: () => { /* silent */ },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 30_000);

  afterEach(async () => {
    for (const client of clients.splice(0)) client.disconnect();
    await new Promise<void>((resolve) => hub?.io?.close?.(() => resolve()) ?? resolve());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function join(userId: string, mode: 'member' | 'master-out' | 'visual-out' = 'member') {
    const socket = ioClient(baseUrl, {
      path: '/webrtc-signaling',
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    clients.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('connect_error', reject);
    });
    let joined = false;
    socket.once('session-members', () => { joined = true; });
    socket.emit('join-session', { userId, mode });
    await waitFor(() => joined);
    return socket;
  }

  const settingsOf = (pluginId: string) => runtime.session.getPluginSettings(pluginId)?.settings ?? null;

  async function holdAndWrite(socket: ClientSocket, userId: string, pluginId: string, values: Array<Record<string, unknown>>) {
    socket.emit('plugin-lock', { pluginId });
    await waitFor(() => runtime.session.lockOwner(pluginId) === userId);
    for (const settings of values) {
      socket.emit('plugin-settings', { pluginId, settings });
      await waitFor(() => JSON.stringify(settingsOf(pluginId)) === JSON.stringify(settings));
      await sleep(700); // außerhalb des Zusammenfassungsfensters = eigener Schritt
    }
  }

  it('Main-Ausgang: ein lebendiger Halter bleibt, ein verstummter gibt die Adresse an das Ersatzgerät ab', async () => {
    const outputs = () => [...hub.io.sockets.sockets.values()].filter((s: any) => s.data?.sessionMode === 'master-out').map((s: any) => s.data.sessionUserId);
    const apply = async (userId: string) => {
      const socket = ioClient(baseUrl, { path: '/webrtc-signaling', transports: ['websocket'], reconnection: false, forceNew: true });
      clients.push(socket);
      let busy = false;
      socket.on('output-busy', () => { busy = true; });
      await waitFor(() => socket.connected);
      socket.emit('join-session', { userId, mode: 'master-out' });
      await waitFor(() => busy || outputs().includes(userId), 6_000);
      return busy;
    };
    const pa = await join('pa', 'master-out');
    pa.on('output-probe', (ack: () => void) => ack());
    expect(await apply('zweites')).toBe(true);
    expect(outputs()).toEqual(['pa']);
    pa.off('output-probe');
    expect(await apply('ersatz')).toBe(false);
    expect(outputs()).toEqual(['ersatz']);
    await waitFor(() => !pa.connected); // die Trennung kommt beim alten Gerät einen Netzschritt später an
  }, 20_000);

  it('Undo an Plugin A ändert B–D nicht und erreicht alle vier Nutzer', async () => {
    const users = ['u1', 'u2', 'u3', 'u4'];
    const plugins = ['effect', 'eq', 'dsp', 'drop'];
    const sockets = await Promise.all(users.map((u) => join(u)));
    const seen: Array<Array<Record<string, unknown>>> = sockets.map(() => []);
    sockets.forEach((s, i) => s.on('plugin-settings', (m: Record<string, unknown>) => { if (m.pluginId === 'effect') seen[i].push(m); }));
    for (let i = 0; i < 4; i += 1) await holdAndWrite(sockets[i], users[i], plugins[i], [{ v: 1 }, { v: 2 }]);
    const others = plugins.slice(1).map((p) => JSON.stringify(settingsOf(p)));
    seen.forEach((list) => list.splice(0));
    sockets[0].emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => settingsOf('effect')?.v === 1);
    await waitFor(() => seen.every((list) => list.some((m) => (m.settings as { v?: number })?.v === 1)));
    expect(plugins.slice(1).map((p) => JSON.stringify(settingsOf(p)))).toEqual(others);
  }, 20_000);

  it('weist Fremde ab', async () => {
    const a = await join('alice');
    const b = await join('bob');
    await holdAndWrite(a, 'alice', 'effect', [{ v: 1 }, { v: 2 }]);
    let rejected: Record<string, unknown> | null = null;
    b.on('plugin-undo-rejected', (m: Record<string, unknown>) => { rejected = m; });
    b.emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => rejected !== null);
    expect(rejected).toMatchObject({ reason: 'not-owner' });
    expect(settingsOf('effect')).toEqual({ v: 2 });
    expect(runtime.undoHistory.summary('effect').undoCount).toBe(2);
  });

  it('behält den Verlauf nach Halterwechsel', async () => {
    const a = await join('alice');
    const b = await join('bob');
    await holdAndWrite(a, 'alice', 'effect', [{ v: 1 }, { v: 2 }]);
    a.emit('plugin-unlock', { pluginId: 'effect' });
    await waitFor(() => runtime.session.lockOwner('effect') === null);
    b.emit('plugin-lock', { pluginId: 'effect' });
    await waitFor(() => runtime.session.lockOwner('effect') === 'bob');
    b.emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => settingsOf('effect')?.v === 1);
  });

  it('Redo nach Undo; neuer Schritt löscht Redo', async () => {
    const a = await join('alice');
    const states: Array<Record<string, unknown>> = [];
    a.on('plugin-undo-state', (m: Record<string, unknown>) => states.push(m));
    await holdAndWrite(a, 'alice', 'effect', [{ v: 1 }, { v: 2 }]);
    a.emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => settingsOf('effect')?.v === 1);
    a.emit('plugin-redo', { pluginId: 'effect' });
    await waitFor(() => settingsOf('effect')?.v === 2);
    a.emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => settingsOf('effect')?.v === 1);
    expect(runtime.undoHistory.summary('effect').redoCount).toBe(1);
    a.emit('plugin-settings', { pluginId: 'effect', settings: { v: 9 } });
    await waitFor(() => settingsOf('effect')?.v === 9);
    await waitFor(() => runtime.undoHistory.summary('effect').redoCount === 0);
    expect(states.at(-1)).toMatchObject({ pluginId: 'effect', redoCount: 0 });
  });

  it('fasst schnelle Reglerbewegungen zu einem Schritt zusammen', async () => {
    const a = await join('alice');
    a.emit('plugin-lock', { pluginId: 'effect' });
    await waitFor(() => runtime.session.lockOwner('effect') === 'alice');
    for (let v = 1; v <= 5; v += 1) a.emit('plugin-settings', { pluginId: 'effect', settings: { cutoff: v } });
    await waitFor(() => settingsOf('effect')?.cutoff === 5);
    expect(runtime.undoHistory.summary('effect').undoCount).toBe(1);
    a.emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => JSON.stringify(settingsOf('effect')) === '{}');
  });

  it('H4: eine Zieh-Geste mit Pause wird genau ein Schritt, getrennt vom vorherigen', async () => {
    const a = await join('alice');
    await holdAndWrite(a, 'alice', 'effect', [{ v: 1 }]);
    a.emit('plugin-undo-gesture', { pluginId: 'effect', phase: 'begin' });
    for (const v of [2, 3, 4]) {
      a.emit('plugin-settings', { pluginId: 'effect', settings: { v } });
      await waitFor(() => settingsOf('effect')?.v === v);
      await sleep(v === 3 ? 700 : 20); // Pause länger als das Zeitfenster mitten im Ziehen
    }
    a.emit('plugin-undo-gesture', { pluginId: 'effect', phase: 'end' });
    a.emit('plugin-settings', { pluginId: 'effect', settings: { v: 5 } });
    await waitFor(() => settingsOf('effect')?.v === 5);
    await waitFor(() => runtime.undoHistory.summary('effect').undoCount === 3);
    a.emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => settingsOf('effect')?.v === 4);
    a.emit('plugin-undo', { pluginId: 'effect' });
    await waitFor(() => settingsOf('effect')?.v === 1);
  }, 15_000);

  it('H4: Gesten-Meldungen von Nicht-Haltern wirken nicht', async () => {
    const a = await join('alice');
    const b = await join('bob');
    await holdAndWrite(a, 'alice', 'effect', [{ v: 1 }]);
    // Würde der Server Bobs Meldung annehmen, versiegelte sie Alices Schritt.
    a.emit('plugin-settings', { pluginId: 'effect', settings: { v: 2 } });
    await waitFor(() => settingsOf('effect')?.v === 2);
    b.emit('plugin-undo-gesture', { pluginId: 'effect', phase: 'begin' });
    await sleep(50);
    a.emit('plugin-settings', { pluginId: 'effect', settings: { v: 3 } });
    await waitFor(() => settingsOf('effect')?.v === 3);
    await sleep(50);
    expect(runtime.undoHistory.summary('effect').undoCount).toBe(2);
  }, 15_000);

  it('H2: spatial nutzt den gemeinsamen Verlauf (Halter undo, Fremde abgewiesen)', async () => {
    const a = await join('alice');
    const b = await join('bob');
    const sceneA = { version: 'spatialMONK-v1', sources: [{ id: 1, az: 0 }] };
    const sceneB = { version: 'spatialMONK-v1', sources: [{ id: 1, az: 45 }] };
    await holdAndWrite(a, 'alice', 'spatial', [sceneA, sceneB]);
    let rejected: Record<string, unknown> | null = null;
    b.on('plugin-undo-rejected', (m: Record<string, unknown>) => { rejected = m; });
    b.emit('plugin-undo', { pluginId: 'spatial' });
    await waitFor(() => rejected !== null);
    expect(settingsOf('spatial')).toEqual(sceneB);
    const seenByB: Array<Record<string, unknown>> = [];
    b.on('plugin-settings', (m: Record<string, unknown>) => { if (m.pluginId === 'spatial') seenByB.push(m); });
    a.emit('plugin-undo', { pluginId: 'spatial' });
    await waitFor(() => JSON.stringify(settingsOf('spatial')) === JSON.stringify(sceneA));
    await waitFor(() => seenByB.some((m) => JSON.stringify(m.settings) === JSON.stringify(sceneA)));
  }, 15_000);
});
