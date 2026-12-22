import { afterEach, describe, expect, it, vi } from 'vitest';
import { V2LiveSink } from '../src/core/audio/backends/V2LiveSink';

// 2026-12-22: PLAY doppelt getippt → zwei Prozessoren am Ausgang, STOP erreichte nur einen.
describe('V2LiveSink.connect ist single-flight', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  it('zwei gleichzeitige Aufbauten erzeugen genau einen Knoten', async () => {
    const nodes: unknown[] = [];
    vi.stubGlobal('AudioWorkletNode', class {
      port = { postMessage: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), start: vi.fn(), onmessage: null };
      constructor() { nodes.push(this); }
      connect() {} disconnect() {} addEventListener() {} removeEventListener() {}
    });
    const ctx = { sampleRate: 48000, currentTime: 0, destination: {}, audioWorklet: { addModule: () => new Promise<void>((r) => setTimeout(r, 5)) } } as unknown as AudioContext;
    const sink = new V2LiveSink();
    const [a, b] = await Promise.all([sink.connect(ctx), sink.connect(ctx)]);
    expect(a).toBe(b);
    expect(nodes).toHaveLength(1);
  });
});
