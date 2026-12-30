// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const { update, engine } = vi.hoisted(() => ({ update: vi.fn(), engine: {} as Record<string, ReturnType<typeof vi.fn>> }));
const setPluginTrack = vi.hoisted(() => vi.fn());
vi.mock('../src/core/audio/monitor/privateMonitorTransport', () => ({
  PrivateMonitorTransport: class { update = update; setPluginTrack = setPluginTrack; dispose() {} },
}));
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: {} }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: Object.assign(engine, {
  setPrivateMainMonitorStream: vi.fn().mockResolvedValue(undefined), setPluginReturn: vi.fn().mockResolvedValue(undefined), disconnectMasterStreamDestination: vi.fn(),
  createMasterStreamDestination: vi.fn((except: string) => tap(`main-ohne-${except}`)), createOwnMainDestination: vi.fn(() => tap('eigene')),
}) }));
const tap = (id: string) => { const t = { id, stop: vi.fn() }; return { stream: { id, getAudioTracks: () => [t], getTracks: () => [t] } }; };
import { usePrivateMonitor } from '../src/hooks/usePrivateMonitor';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });
it('includes the local user when session peers omit self, including after membership changes', () => {
  const { rerender } = renderHook(({ userId, memberIds }) => usePrivateMonitor({ userId, ownerId: 'owner', memberIds }), {
    initialProps: { userId: 'listener', memberIds: ['owner', 'other'] },
  });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ memberIds: ['listener', 'other', 'owner'] }));
  rerender({ userId: 'listener', memberIds: ['owner', 'listener', 'new'] });
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ memberIds: ['listener', 'new', 'owner'] }));
});
it('DJ: jedes Mitglied bekommt den Main ohne die eigenen Plugins', () => {
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => usePrivateMonitor({ userId: 'owner', ownerId: 'owner', memberIds: ['a', 'b'] }));
  act(() => { vi.advanceTimersByTime(1100); });
  const streams = update.mock.lastCall![0].streams as Map<string, { id: string }>;
  expect([...streams].map(([id, s]) => [id, s.id])).toEqual([['a', 'main-ohne-a'], ['b', 'main-ohne-b']]);
  expect(engine.createMasterStreamDestination).toHaveBeenCalledTimes(2);
  expect(engine.createOwnMainDestination).not.toHaveBeenCalled();
  expect(result.current).toBe('sending');
  unmount();
  expect(engine.disconnectMasterStreamDestination).toHaveBeenCalledTimes(2);
});
it('Mitglied: schickt nur die eigenen Plugins und hört beim Wechsel damit auf', () => {
  vi.useFakeTimers();
  const { unmount } = renderHook(() => usePrivateMonitor({ userId: 'a', ownerId: 'owner', memberIds: ['owner', 'a'] }));
  act(() => { vi.advanceTimersByTime(1100); });
  expect(setPluginTrack.mock.lastCall![0]).toMatchObject({ id: 'eigene' });
  expect(engine.createMasterStreamDestination).not.toHaveBeenCalled();
  unmount();
  expect(setPluginTrack).toHaveBeenLastCalledWith(null);
});
it('DJ: kommt jemand dazu oder geht, bleiben die Abgriffe der anderen bestehen', () => {
  vi.useFakeTimers();
  const { rerender } = renderHook(({ memberIds }) => usePrivateMonitor({ userId: 'owner', ownerId: 'owner', memberIds }), { initialProps: { memberIds: ['a', 'b'] } });
  act(() => { vi.advanceTimersByTime(10); });
  rerender({ memberIds: ['a', 'c'] });
  act(() => { vi.advanceTimersByTime(10); });
  expect(engine.createMasterStreamDestination.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'c']);
  expect(engine.disconnectMasterStreamDestination).toHaveBeenCalledTimes(1);
  expect([...(update.mock.lastCall![0].streams as Map<string, unknown>).keys()]).toEqual(['a', 'c']);
});
