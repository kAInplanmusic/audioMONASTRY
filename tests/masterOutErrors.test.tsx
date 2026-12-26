// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
const { manager, transport } = vi.hoisted(() => ({
  manager: { onSessionUpdate: (_info: any) => {}, onOutputBusy: vi.fn(() => () => {}), sendEndpointReport: vi.fn(), requestBackendMainTicket: vi.fn(async () => ({ ticket: 'ticket', session: 'studio', role: 'pa' })), createBackendMainSocket: vi.fn() },
  transport: { callbacks: null as any, socket: { onclose: null as null | (() => void), close: vi.fn() }, activate: vi.fn(async () => {}), play: vi.fn(async () => true), reset: vi.fn(), connects: 0, close: vi.fn(async () => {}) },
}));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: manager }));
vi.mock('../src/core/transport/backendMainClient', () => ({
  BackendMainPlayback: class { activate = transport.activate; play = transport.play; reset = transport.reset; progress = () => null; close = transport.close; },
  connectBackendMain: (_ticket: unknown, callbacks: unknown) => { transport.connects += 1; transport.callbacks = callbacks; return transport.socket; },
}));
import { MasterOutPage } from '../src/pages/MasterOutPage';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function setup() {
  transport.callbacks = null; transport.socket.onclose = null;
  const div = document.createElement('div'); const root = createRoot(div);
  await act(async () => root.render(<MasterOutPage />));
  await act(async () => { manager.onSessionUpdate({ joined: true }); await Promise.resolve(); });
  return { div, root };
}
it('shows the first backend error and ignores a later socket close', async () => {
  const { div, root } = await setup();
  await act(async () => { transport.callbacks.error(new Error('FLAC decode failed')); transport.socket.onclose?.(); });
  expect(div.textContent).toContain('FLAC decode failed');
  expect(div.textContent).toContain('Ausgabe gestoppt');
  expect(div.textContent).not.toContain('Backend Main connection closed');
  await act(async () => root.unmount());
});
it('does not let stale backend ready or delayed playback clear an error', async () => {
  let finish!: (value: boolean) => void;
  transport.play.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { div, root } = await setup();
  await act(async () => { transport.callbacks.ready({ sampleRate: 96000, channels: 2 }); });
  await act(async () => { div.querySelector('button')!.click(); });
  let pending!: Promise<void>;
  await act(async () => { pending = transport.callbacks.chunk({ sampleRate: 96000 }, new ArrayBuffer(0)); await Promise.resolve(); });
  await act(async () => { transport.callbacks.error(new Error('Main underrun')); transport.callbacks.ready({ sampleRate: 96000, channels: 2 }); finish(true); await pending; });
  expect(div.textContent).toContain('Main underrun'); expect(div.textContent).toContain('Ausgabe gestoppt');
  expect(div.textContent).not.toContain('Backend-Main aktiv');
  await act(async () => root.unmount());
});
it('verbindet nach einem Abbruch von selbst neu und spielt ohne neues Antippen weiter', async () => {
  vi.useFakeTimers();
  try {
    const { div, root } = await setup();
    const ready = () => act(async () => { transport.callbacks.ready({ sampleRate: 96000, channels: 2 }); });
    await ready();
    await act(async () => { div.querySelector('button')!.click(); });
    const connects = transport.connects; transport.reset.mockClear(); transport.close.mockClear(); transport.activate.mockClear();
    await act(async () => { transport.socket.onclose?.(); });
    expect(div.textContent).toContain('Verbindet automatisch neu');
    expect(transport.reset).toHaveBeenCalledTimes(1); expect(transport.close).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(999); }); expect(transport.connects).toBe(connects);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); }); expect(transport.connects).toBe(connects + 1);
    await ready();
    expect(transport.activate).toHaveBeenCalledWith(96000);
    await act(async () => { await transport.callbacks.chunk({ sampleRate: 96000 }, new ArrayBuffer(0)); });
    expect(div.textContent).toContain('Backend-Main aktiv');
    expect(div.textContent).not.toContain('connection closed');
    await act(async () => { transport.socket.onclose?.(); root.unmount(); });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(transport.connects).toBe(connects + 1);
  } finally { vi.useRealTimers(); }
});
