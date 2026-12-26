import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createReconnector, RECONNECT_DELAYS_MS, RECONNECT_STABLE_MS } from '../src/core/transport/reconnector';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('wartet länger je Fehlversuch und plant nie zwei Versuche gleichzeitig', () => {
  const attempt = vi.fn();
  const r = createReconnector(attempt);
  for (const [i, delay] of [...RECONNECT_DELAYS_MS, 30_000].entries()) {
    r.lost(); r.lost();
    vi.advanceTimersByTime(delay - 1); expect(attempt).toHaveBeenCalledTimes(i);
    vi.advanceTimersByTime(1); expect(attempt).toHaveBeenCalledTimes(i + 1);
  }
});

it('setzt die Wartezeit erst nach einer stabilen Verbindung zurück', () => {
  const attempt = vi.fn();
  const r = createReconnector(attempt);
  r.lost(); vi.advanceTimersByTime(1_000);
  r.connected(); vi.advanceTimersByTime(500); r.lost();
  vi.advanceTimersByTime(1_000); expect(attempt).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1_000); expect(attempt).toHaveBeenCalledTimes(2);
  r.connected(); vi.advanceTimersByTime(RECONNECT_STABLE_MS); r.lost();
  vi.advanceTimersByTime(1_000); expect(attempt).toHaveBeenCalledTimes(3);
});

it('now() ersetzt den geplanten Versuch, stop() beendet alles', () => {
  const attempt = vi.fn();
  const r = createReconnector(attempt);
  r.lost(); r.now(); vi.advanceTimersByTime(60_000); expect(attempt).toHaveBeenCalledTimes(1);
  r.lost(); r.stop(); r.now(); r.lost(); vi.advanceTimersByTime(60_000); expect(attempt).toHaveBeenCalledTimes(1);
});
