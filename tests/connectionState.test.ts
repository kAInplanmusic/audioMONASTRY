// @vitest-environment jsdom
/** Verbindungsstand des Studio-Sockets: was die Oberfläche über Abriss, Rückkehr und fehlenden Zugang erfährt. */
import { afterEach, describe, expect, it, vi } from 'vitest';
const { handlers, socket } = vi.hoisted(() => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const socket: any = { id: 's', connected: false, active: true, on: (event: string, cb: any) => { handlers.set(event, cb); }, emit: vi.fn(), connect: vi.fn(), disconnect: vi.fn() };
  socket.disconnect.mockReturnValue(socket);
  return { handlers, socket };
});
vi.mock('socket.io-client', () => ({ io: () => socket }));
vi.mock('../src/config/webrtc', () => ({ rtcConfig: {}, refreshIceConfig: vi.fn() }));
import { webRTCManager as manager } from '../src/utils/WebRTCManager';

let off = () => {};
const listen = () => { const seen: string[] = []; off = manager.onConnectionState((s) => seen.push(s)); return seen; };
afterEach(() => { off(); socket.active = true; socket.connected = false; vi.clearAllMocks(); });

describe('Verbindungsstand am WebRTCManager', () => {
  it('meldet Abriss und Rückkehr', () => {
    handlers.get('connect')!();
    const seen = listen();
    handlers.get('disconnect')!('transport close');
    handlers.get('connect')!();
    expect(seen).toEqual(['online', 'reconnecting', 'online']);
  });

  it('meldet fehlenden Zugang als eigenen Stand', () => {
    const seen = listen();
    socket.active = false;
    handlers.get('connect_error')!(new Error('unauthorized'));
    expect(seen.at(-1)).toBe('denied');
  });

  it('meldet „stopped“, wenn der Browser nicht von selbst neu verbindet', () => {
    const seen = listen();
    socket.active = false;
    handlers.get('connect_error')!(new Error('maintenance'));
    expect(seen.at(-1)).toBe('stopped');
    handlers.get('connect')!();
    handlers.get('disconnect')!('io server disconnect');
    expect(seen.at(-1)).toBe('stopped');
  });

  it('verbindet auf Wunsch sofort neu, stört aber keine stehende Verbindung', () => {
    manager.reconnectNow();
    expect(socket.connect).toHaveBeenCalledTimes(1);
    socket.connected = true;
    manager.reconnectNow();
    expect(socket.connect).toHaveBeenCalledTimes(1);
  });
});
