// @vitest-environment jsdom
/**
 * A4 / R9: Der Studio-AudioProvider baut nie einen eigenen WebRTC-Master-Empfaenger.
 * AUDIT-2026-12-02: Der fruehere Legacy-Empfaenger unter /master-out ist entfernt
 * (main.tsx bindet den Provider dort nicht ein; /master-out laeuft ueber WS+FLAC).
 */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ pcs: [] as unknown[], transportStart: vi.fn() }));
vi.mock('../src/core/audio/compat/nativeAudioKit', () => ({
  start: vi.fn(async () => {}), context: { rawContext: {} },
  Transport: { bpm: { value: 0 }, start: mocks.transportStart, seconds: 0 }, Destination: {},
}));
vi.mock('../src/core/audio/worklets/loadAudioWorklets', () => ({ ensureAudioWorkletsLoaded: async () => ({ fallback: [] }) }));
import { AudioProvider, useAudio } from '../src/context/AudioContext';
class Peer { constructor() { mocks.pcs.push(this); } close() {} }
vi.stubGlobal('RTCPeerConnection', Peer);
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
async function mountAt(path: string) {
  window.history.replaceState({}, '', path);
  const div = document.createElement('div'); const root = createRoot(div);
  let start: (() => Promise<void>) | undefined;
  function Child() { start = useAudio().startAudio; return null; }
  await act(async () => { root.render(<AudioProvider><Child /></AudioProvider>); });
  await act(async () => { await start!(); });
  return root;
}
describe('A4 HTTP master receiver', () => {
  it('never creates a receiver in a studio browser', async () => {
    const before = mocks.pcs.length;
    const root = await mountAt('/');
    expect(mocks.pcs.length).toBe(before);
    expect(mocks.transportStart).toHaveBeenCalled();
    await act(async () => root.unmount());
  });
  it('creates no RTC receiver at /master-out either (R9: WS+FLAC, no RTC audio track)', async () => {
    const before = mocks.pcs.length;
    const root = await mountAt('/master-out');
    expect(mocks.pcs.length).toBe(before);
    await act(async () => root.unmount());
  });
  it('starts the transport only once', async () => {
    mocks.transportStart.mockClear();
    const root = await mountAt('/');
    expect(mocks.transportStart).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });
});
