import { hasAiMode } from '../src/core/session/pluginDelegation';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRealtimeHub } from '../server/realtime';
import { createSessionRuntime } from '../server/sessionRuntime';
import { CANONICAL_PLUGIN_IDS } from '../src/plugins/adapters';
import { LEGACY_PLUGIN_ALIASES, resolveCanonicalPluginId } from '../src/plugins/legacyAliases';

/**
 * Testplan Plugins, Sperren: echter Signalling-Hub und echter Koordinator, zwei Nutzer.
 * Alle 16 kanonischen IDs und alle Alt-Namen; ändern darf nur Halter oder gültige Delegation.
 */
const runtime = createSessionRuntime();
const server = http.createServer();
let hub: Awaited<ReturnType<typeof createRealtimeHub>>;
let a: Socket;
let b: Socket;

/** Sendet und wartet auf die Antwort für genau dieses Plugin. */
function ask(socket: Socket, event: string, data: { pluginId: string } & Record<string, unknown>, ...answers: string[]): Promise<{ event: string; reason?: string; revision?: number }> {
  return new Promise((resolve, reject) => {
    const off: (() => void)[] = [];
    const timer = setTimeout(() => { off.forEach((f) => f()); reject(new Error(`${event} ${data.pluginId}: keine Antwort`)); }, 4000);
    for (const name of answers) {
      const handler = (msg: { pluginId?: string }) => {
        if (msg?.pluginId !== data.pluginId) return;
        clearTimeout(timer);
        off.forEach((f) => f());
        resolve({ ...msg, event: name });
      };
      socket.on(name, handler);
      off.push(() => socket.off(name, handler));
    }
    socket.emit(event, data);
  });
}
const settings = (s: Socket, pluginId: string, value: number, delegationGeneration?: string) =>
  ask(s, 'plugin-settings', { pluginId, settings: { value }, ...(delegationGeneration ? { delegationGeneration } : {}) }, 'plugin-settings-ack', 'plugin-settings-rejected');
const state = (s: Socket, pluginId: string, next: string, delegationGeneration?: string) =>
  ask(s, 'plugin-state', { pluginId, state: next, ...(delegationGeneration ? { delegationGeneration } : {}) }, 'plugin-state-ack', 'plugin-state-rejected', 'rbac-denied');
const undo = (s: Socket, pluginId: string) => ask(s, 'plugin-undo', { pluginId }, 'plugin-undo-rejected', 'plugin-settings');
const redo = (s: Socket, pluginId: string) => ask(s, 'plugin-redo', { pluginId }, 'plugin-undo-rejected', 'plugin-settings');
const lock = (s: Socket, pluginId: string) => ask(s, 'plugin-lock', { pluginId }, 'plugin-lock', 'plugin-lock-denied');
const delegation = (s: Socket, data: Record<string, unknown>) =>
  new Promise<{ ok: boolean; record?: { generationId: string } }>((resolve) => { s.emit('plugin-delegation-request', data, resolve); });
const stored = (pluginId: string) => runtime.session.getPluginSettings(pluginId)?.settings ?? null;

beforeAll(async () => {
  hub = await createRealtimeHub(server, {
    sessionRuntime: runtime, pluginLockTtlMs: 60000, addServerAudit: () => {}, resolveSessionMainOutUserId: () => runtime.session.lockOwner('mixer') ?? '',
    studioTokenMissing: false, studioAuthOpen: true, studioAccessToken: '', studioSessionSecret: '', safeTokenEqual: () => false,
    looksLikeStudioSession: () => false, verifyStudioSession: async () => false, log: () => {}, warn: () => {},
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const join = async (userId: string): Promise<Socket> => {
    const socket = io(url, { path: '/webrtc-signaling/', transports: ['websocket'], forceNew: true });
    await new Promise<void>((r) => { socket.once('connect', () => r()); });
    const joined = new Promise<void>((r) => { socket.once('session-members', () => r()); });
    socket.emit('join-session', { userId, mode: 'member' });
    await joined;
    return socket;
  };
  a = await join('human-a');
  b = await join('human-b');
});

afterAll(async () => {
  a?.disconnect(); b?.disconnect();
  await hub.close(); hub.io.close(); runtime.stop();
  await new Promise<void>((r) => { server.close(() => r()); });
});

const ALIASES = Object.keys(LEGACY_PLUGIN_ALIASES);

describe.each([...CANONICAL_PLUGIN_IDS, ...ALIASES])('Sperre %s', (id) => {
  const canonical = (CANONICAL_PLUGIN_IDS as readonly string[]).includes(id);

  it('ohne Sperre: Einstellungen, Undo/Redo, KI-Betrieb und Delegation abgelehnt', async () => {
    // mixerMONK hat immer genau einen Halter (den ersten Nutzer); dort prüft der andere.
    const who = id === 'mixer' ? b : a;
    expect(await settings(who, id, 1)).toMatchObject({ event: 'plugin-settings-rejected', reason: 'not-owner' });
    expect(await settings(who, id, 1, 'erfunden')).toMatchObject({ event: 'plugin-settings-rejected' });
    expect(await undo(who, id)).toMatchObject({ event: 'plugin-undo-rejected', reason: 'not-owner' });
    expect(await redo(who, id)).toMatchObject({ event: 'plugin-undo-rejected', reason: 'not-owner' });
    expect(await state(who, id, 'AUTO_AI')).toMatchObject({ event: 'rbac-denied' });
    expect((await delegation(who, { action: 'start', pluginId: id })).ok).toBe(false);
    expect(stored(id)).toBeNull();
  });

  it('fremde Sperre: kein Weg am Halter vorbei, Stand bleibt', async () => {
    expect((await lock(a, id)).event).toBe('plugin-lock');
    expect((await settings(a, id, 1)).event).toBe('plugin-settings-ack');
    expect((await settings(a, id, 2)).event).toBe('plugin-settings-ack');

    expect((await lock(b, id)).event).toBe('plugin-lock-denied');
    expect(await settings(b, id, 99)).toMatchObject({ event: 'plugin-settings-rejected', reason: 'not-owner' });
    for (const next of ['OFF', 'PRO', 'AUTO_AI']) expect((await state(b, id, next)).event).toBe('rbac-denied');
    expect(await undo(b, id)).toMatchObject({ event: 'plugin-undo-rejected', reason: 'not-owner' });
    expect(await redo(b, id)).toMatchObject({ event: 'plugin-undo-rejected', reason: 'not-owner' });
    expect((await delegation(b, { action: 'start', pluginId: id })).ok).toBe(false);
    b.emit('plugin-unlock', { pluginId: id });
    expect((await lock(b, id)).event).toBe('plugin-lock-denied');

    expect(stored(id)).toEqual({ value: 2 });
    expect(await runtime.resolveLockOwner(id)).toBe('human-a');
  });

  it('Delegation: nur kanonische Quelle, nur eigene gültige Generation, Übernahme widerruft', async () => {
    const granted = await delegation(a, { action: 'start', pluginId: id });
    // mixerMONK, eqMONK und dspMONK haben keinen KI-Modus (Betreiber 2026-12-29).
    if (!canonical || !hasAiMode(id)) {
      expect(granted.ok).toBe(false);
      expect(await runtime.resolveLockOwner(id)).toBe('human-a');
      return;
    }
    // masterMONK braucht zusätzlich den Mixer-Halter; den hat human-a aus der Tabelle (mixer steht zuerst).
    expect(granted.ok).toBe(true);
    const generation = granted.record!.generationId;
    expect(await runtime.resolveLockOwner(id)).toBeNull();
    expect((await settings(a, id, 3, generation)).event).toBe('plugin-settings-ack');
    expect((await settings(a, id, 98)).event).toBe('plugin-settings-rejected');
    expect((await settings(b, id, 98, generation)).event).toBe('plugin-settings-rejected');
    expect((await state(b, id, 'OFF', generation)).event).toBe('rbac-denied');
    expect((await state(b, id, 'OFF')).event).toBe('rbac-denied');
    expect((await lock(b, id)).event).toBe('plugin-lock');
    expect((await settings(a, id, 98, generation)).event).toBe('plugin-settings-rejected');
    expect(stored(id)).toEqual({ value: 3 });
  });
});

it('ein Alt-Name ändert nie den Stand des kanonischen Plugins', () => {
  for (const [alias, target] of Object.entries(LEGACY_PLUGIN_ALIASES)) {
    expect(resolveCanonicalPluginId(alias)).toBe(target);
    expect(stored(alias)).toEqual({ value: 2 });
    expect(stored(target)).toEqual({ value: 3 });
  }
});

it('geerbte Objektnamen sind keine Plugin-IDs', () => {
  for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty', '', 'ai', 'mastergraph']) expect(resolveCanonicalPluginId(id)).toBeNull();
});
