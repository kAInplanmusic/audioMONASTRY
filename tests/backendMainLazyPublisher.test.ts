import { expect, it, vi } from 'vitest';
import { createBackendMainLazyPublisher } from '../src/core/audio/backendMainLazyPublisher';
import type { BackendMainPublisher } from '../src/core/audio/backendMainPublisher';
import type { PluginAudioBlock } from '../src/plugins/plugin_interface';
const block = (value: number): PluginAudioBlock => ({ channels: [new Float32Array(480).fill(value), new Float32Array(480).fill(value)], frameCount: 480, sampleRate: 48000, timestamp: 0 });
const mockPublisher = (): BackendMainPublisher => ({
  send: vi.fn(),
  close: vi.fn(),
  getClipCount: vi.fn(() => 0) as unknown as () => number,
  getOverCount: () => 0
});

it('opens only on real source audio and preserves all queued samples through the fresh handshake', async () => {
  const send = vi.fn(), close = vi.fn(), error = vi.fn();
  const open = vi.fn(async () => { const p = mockPublisher(); p.send = send; p.close = close; return p; });
  const lazy = createBackendMainLazyPublisher(open, error);
  lazy.send(block(0)); expect(open).not.toHaveBeenCalled();
  const first = block(.25), second = block(0); lazy.send(first); lazy.send(second); await Promise.resolve();
  expect(open).toHaveBeenCalledOnce(); expect(send.mock.calls.map(call => call[0])).toEqual([first, second]);
  lazy.close(); lazy.close(); expect(close).toHaveBeenCalledOnce(); expect(error).not.toHaveBeenCalled();
});
it('closes a late handshake after authority ends', async () => {
  const close = vi.fn(), send = vi.fn(); let resolve!: (value: BackendMainPublisher) => void;
  const lazy = createBackendMainLazyPublisher(() => new Promise(done => { resolve = done; }), vi.fn());
  lazy.send(block(.5)); lazy.close(); resolve({ send, close, getClipCount: () => 0, getOverCount: () => 0 });
  await Promise.resolve();
  expect(close).toHaveBeenCalledOnce(); expect(send).not.toHaveBeenCalled();
});
it('fails closed when a handshake cannot drain its bounded queue', () => {
  const error = vi.fn(); const lazy = createBackendMainLazyPublisher(() => new Promise(() => {}), error);
  for (let n = 0; n < 120; n++) lazy.send(block(.25));
  expect(error).toHaveBeenCalledOnce(); expect(error.mock.calls[0][0].message).toContain('1000ms');
});

it('retires a drained idle stream and starts a fresh timeline for the next real source output', async () => {
  const first = mockPublisher(), second = mockPublisher();
  const open = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const lazy = createBackendMainLazyPublisher(open, vi.fn());
  lazy.send(block(.25)); await Promise.resolve();
  for (let n = 0; n < 201; n++) lazy.send(block(0));
  expect(first.close).toHaveBeenCalledOnce(); expect(open).toHaveBeenCalledOnce();
  const resumed = block(.5); lazy.send(resumed); await Promise.resolve();
  expect(open).toHaveBeenCalledTimes(2); expect(second.send).toHaveBeenCalledWith(resumed);
  lazy.close();
});

it('delegates getClipCount to the transport when open', async () => {
  const getClipCount = vi.fn(() => 42);
  const first = mockPublisher();
  Object.defineProperty(first, 'getClipCount', { value: getClipCount });
  const open = vi.fn().mockResolvedValueOnce(first);
  const lazy = createBackendMainLazyPublisher(open, vi.fn());
  lazy.send(block(.25)); await Promise.resolve();
  expect(lazy.getClipCount()).toBe(42);
  lazy.close();
});

it('returns 0 for getClipCount when transport not yet open', () => {
  const lazy = createBackendMainLazyPublisher(() => new Promise(() => {}), vi.fn());
  lazy.send(block(0));
  expect(lazy.getClipCount()).toBe(0);
});
it('sendet einen langen Startpuffer in kurzen Portionen, vollständig und in der richtigen Reihenfolge', async () => {
  vi.useFakeTimers();
  try {
    let clock = 0, resolve!: (value: BackendMainPublisher) => void;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const sent: number[] = [], transport = mockPublisher();
    transport.send = (item) => { clock += 1.5; sent.push(item.channels[0][0]); }; // Umrechnen eines Blocks: 1,5 ms
    const lazy = createBackendMainLazyPublisher(() => new Promise(done => { resolve = done; }), vi.fn());
    const values = Array.from({ length: 90 }, (_, i) => Math.fround((i + 1) / 128));
    for (const value of values.slice(0, 80)) lazy.send(block(value));
    resolve(transport); await Promise.resolve();
    expect(sent.length, 'erste Portion bleibt kurz').toBe(3);
    // Neue Blöcke überholen den Rest nicht.
    for (const value of values.slice(80)) { const before = clock; lazy.send(block(value)); expect(clock - before).toBeLessThan(6); }
    await vi.runAllTimersAsync();
    expect(sent).toEqual(values);
    lazy.close(); now.mockRestore();
  } finally { vi.useRealTimers(); }
});
