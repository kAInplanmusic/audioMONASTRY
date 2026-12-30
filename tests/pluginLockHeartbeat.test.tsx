// @vitest-environment jsdom
/**
 * Ein Lebenszeichen des Halters verlängert nur die Lease. Die App darf dafür nicht neu zeichnen:
 * bei vier Nutzern blockierte das alle paar Sekunden jeden Browser und bremste den Ton.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

type Listener = (msg: unknown) => void;
const on: Record<string, Listener> = {};
const listen = (name: string) => (cb: Listener) => { on[name] = cb; return () => {}; };
const rtc = {
  userId: 'ich', delegationProof: () => null, requestSessionResync: vi.fn(), sendPluginLock: vi.fn(), sendPluginUnlock: vi.fn(), sendPluginLockTransfer: vi.fn(),
  onPluginLock: listen('lock'), onPluginUnlock: listen('unlock'), onPluginLockDenied: listen('denied'), onPluginLocksSync: listen('sync'), onSessionState: listen('state'),
};
vi.mock('../src/utils/WebRTCManager', () => ({ webRTCManager: rtc }));
const { PluginManagerProvider, usePluginManager } = await import('../src/context/PluginManagerContext');

function mount() {
  let renders = 0;
  const view = renderHook(() => { renders++; return usePluginManager(); }, { wrapper: PluginManagerProvider });
  return { view, renders: () => renders };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

describe('Lebenszeichen der Plugin-Sperren', () => {
  it('Verlängerung durch andere und eigenes Lebenszeichen zeichnen nichts neu', () => {
    const { view, renders } = mount();
    act(() => { on.lock({ pluginId: 'song', lockedBy: 'andere', timestamp: Date.now(), ttl: 60_000 }); });
    act(() => { view.result.current.requestLock('drop', 'ich'); });
    const before = renders(), locks = view.result.current.pluginLocks;
    act(() => { on.lock({ pluginId: 'song', lockedBy: 'andere', timestamp: Date.now() + 20_000, ttl: 60_000 }); });
    act(() => { on.sync({ locks: { song: { active: true, lockedBy: 'andere', timestamp: Date.now() + 20_000 }, drop: { active: true, lockedBy: 'ich', timestamp: Date.now() } } }); });
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(rtc.sendPluginLock).toHaveBeenCalledTimes(2);
    expect(view.result.current.pluginLocks).toBe(locks);
    expect(renders()).toBe(before);
  });

  it('die Verlängerung zählt trotzdem: die Sperre läuft erst nach der letzten Lease ab', () => {
    const { view } = mount();
    const lock = () => on.lock({ pluginId: 'song', lockedBy: 'andere', timestamp: Date.now(), ttl: 60_000 });
    act(lock);
    act(() => { vi.advanceTimersByTime(50_000); });
    act(lock);
    act(() => { vi.advanceTimersByTime(50_000); });
    expect(view.result.current.pluginLocks.song).toMatchObject({ active: true, lockedBy: 'andere' });
    act(() => { vi.advanceTimersByTime(50_000); });
    expect(view.result.current.pluginLocks.song.active).toBe(false);
  });

  it('ein Halterwechsel und eine Freigabe erscheinen sofort', () => {
    const { view } = mount();
    act(() => { on.lock({ pluginId: 'song', lockedBy: 'andere' }); });
    expect(view.result.current.pluginLocks.song.lockedBy).toBe('andere');
    act(() => { on.lock({ pluginId: 'song', lockedBy: 'dritte' }); });
    expect(view.result.current.pluginLocks.song.lockedBy).toBe('dritte');
    act(() => { on.unlock({ pluginId: 'song' }); });
    expect(view.result.current.pluginLocks.song.active).toBe(false);
  });
});
