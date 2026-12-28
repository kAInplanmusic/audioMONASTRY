import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { Server } from 'socket.io';
import { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import { KEY, run } from '../scripts/production/live-marker.mjs';

let http: HttpServer | undefined;
let io: Server | undefined;
afterEach(async () => { await io?.close(); http?.close(); });

/** Nachbau der beiden Serverwege (GET /api/store, store-set/-remove) auf dem echten Studio-Speicher. */
async function start(full = false) {
  const session = new AuthoritativeSession();
  http = createServer((req, res) => {
    if (req.headers['x-studio-token'] !== 't') { res.statusCode = 401; res.end(); return; }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok', entries: session.storeAll() }));
  });
  io = new Server(http, { path: '/webrtc-signaling' });
  io.on('connection', (socket) => {
    socket.on('join-session', () => socket.emit(full ? 'session-full' : 'session-members', {}));
    socket.on('store-set', (d) => { session.storeSet(d.key, d.value, 'generalprobe'); });
    socket.on('store-remove', (d) => { session.storeRemove(d.key); });
    socket.on('clock-ping', (_d, ack) => ack({}));
  });
  await new Promise<void>((resolve) => { http!.listen(0, '127.0.0.1', resolve); });
  return { session, base: `http://127.0.0.1:${(http.address() as AddressInfo).port}` };
}

describe('Merkzeichen der Generalprobe', () => {
  it('setzt, findet und entfernt genau seinen eigenen Eintrag', async () => {
    const { session, base } = await start();
    session.storeSet('nutzer_preset', '"bleibt"', 'dj');
    expect(await run('check', base, 't')).toEqual({ action: 'check', marker: null, ok: false });
    expect(await run('set', base, 't', 'probe-1')).toEqual({ action: 'set', marker: 'probe-1', ok: true });
    expect(await run('check', base, 't')).toMatchObject({ marker: 'probe-1', ok: true });
    expect(await run('clear', base, 't')).toEqual({ action: 'clear', marker: null, ok: true });
    expect(session.storeAll()).toEqual({ nutzer_preset: '"bleibt"' });
    expect(KEY in session.storeAll()).toBe(false);
  });

  it('meldet volle Session und falschen Zugang als Fehler', async () => {
    const { base } = await start(true);
    await expect(run('set', base, 't')).rejects.toThrow('SESSION_FULL');
    await expect(run('check', base, 'falsch')).rejects.toThrow('STORE_HTTP_401');
  });
});
