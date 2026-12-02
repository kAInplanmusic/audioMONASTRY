/**
 * AUDIT-2026-12-02 · Kill-Switch-Sockellücke
 * ==========================================
 * Befund: Mit `KILL_SWITCH=1` war nur `/api/*` gesperrt; neue Socket-Verbindungen
 * kamen weiter durch. Zusätzlich las der Pod-Wake den Schalter live, die
 * HTTP-Sperre nur beim Start (asymmetrischer Halb-Zustand).
 *
 * Geprüft an einem echten Serverstart mit aktivem Schalter:
 *   - neuer Socket-Handshake mit gültigem Token scheitert mit `maintenance`,
 *   - `/api/*` antwortet 503 mit Code KILL_SWITCH,
 *   - `/api/health` bleibt erreichbar.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

let httpServer: Server;
let baseUrl = '';
let port = 0;

beforeAll(async () => {
  process.env.VITEST = 'true';
  process.env.STUDIO_ACCESS_TOKEN = 'test-studio-token';
  process.env.KILL_SWITCH = '1';
  vi.resetModules();
  const mod = await import('../server');
  const started = await mod.startServer(0);
  if (!started) throw new Error('Server startete nicht');
  httpServer = started.httpServer;
  port = (httpServer.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  delete process.env.KILL_SWITCH;
  delete process.env.STUDIO_ACCESS_TOKEN;
});

describe('Kill-Switch sperrt auch neue Socket-Verbindungen', () => {
  it('neuer Handshake mit gültigem Token wird mit `maintenance` abgelehnt', async () => {
    const { io: ioc } = await import('socket.io-client');
    const client = ioc(`http://127.0.0.1:${port}`, {
      path: '/webrtc-signaling',
      transports: ['websocket'],
      reconnection: false,
      timeout: 3000,
      auth: { token: 'test-studio-token' },
    });
    const outcome = await new Promise<string>((resolve) => {
      client.on('connect', () => resolve('connected'));
      client.on('connect_error', (e: Error) => resolve(e.message));
      setTimeout(() => resolve('timeout'), 5000);
    });
    client.close();
    expect(outcome).toBe('maintenance');
  });

  it('/api/* antwortet 503 KILL_SWITCH, /api/health bleibt erreichbar', async () => {
    const blocked = await fetch(`${baseUrl}/api/webrtc-config`, { headers: { 'x-studio-token': 'test-studio-token' } });
    expect(blocked.status).toBe(503);
    expect((await blocked.json()).code).toBe('KILL_SWITCH');
    const health = await fetch(`${baseUrl}/api/health`);
    expect(health.status).toBe(200);
  });
});
