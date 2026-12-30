// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ emit: (_: string) => {}, reconnectNow: vi.fn() }));
vi.mock('../src/utils/WebRTCManager', () => ({
  webRTCManager: {
    onConnectionState: (cb: (s: string) => void) => { m.emit = cb; cb('online'); return () => { m.emit = () => {}; }; },
    reconnectNow: m.reconnectNow,
  },
}));
import { ConnectionBanner } from '../src/components/ConnectionBanner';

const state = (s: string) => act(() => m.emit(s));
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
beforeEach(() => { vi.useFakeTimers(); render(<ConnectionBanner />); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

describe('ConnectionBanner', () => {
  it('schweigt bei kurzen Aussetzern unter 2 Sekunden', () => {
    state('reconnecting'); wait(1900); state('online'); wait(5000);
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('sagt nach 2 Sekunden, dass Änderungen nicht ankommen', () => {
    state('reconnecting'); wait(2000);
    expect(screen.getByRole('status').textContent).toContain('Verbindung unterbrochen.');
    expect(screen.getByRole('status').textContent).toContain('Änderungen kommen gerade nicht an.');
  });

  it('warnt nach 30 Sekunden mit Knopf, auch wenn weiter Verbindungsfehler eintreffen', () => {
    state('reconnecting');
    for (let i = 0; i < 6; i += 1) { wait(5000); state('reconnecting'); }
    expect(screen.getByRole('alert').textContent).toContain('Keine Verbindung zum Studio.');
    fireEvent.click(screen.getByRole('button', { name: 'Neu verbinden' }));
    expect(m.reconnectNow).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Wir verbinden neu');
  });

  it('meldet die Rückkehr kurz und verschwindet dann', () => {
    state('reconnecting'); wait(3000); state('online');
    expect(screen.getByRole('status').textContent).toBe('Wieder verbunden.');
    wait(4000);
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('führt ohne Zugang zur Anmeldung', () => {
    state('denied');
    expect(screen.getByRole('alert').textContent).toContain('Du bist nicht angemeldet.');
    expect(screen.getByRole('link', { name: 'Anmelden' }).getAttribute('href')).toBe('/login');
  });

  it('bietet sofort den Knopf an, wenn niemand von selbst neu verbindet', () => {
    state('stopped');
    expect(screen.getByRole('button', { name: 'Neu verbinden' })).toBeTruthy();
  });
});
