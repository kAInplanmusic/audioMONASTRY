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
  it('neuer Tonprozessor: Mithörer hängen wieder am reinen Main (Ausgang 2)', async () => {
    const nodes: { to: unknown[][] }[] = [];
    vi.stubGlobal('AudioWorkletNode', class {
      port = { postMessage: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), start: vi.fn(), onmessage: null };
      to: unknown[][] = [];
      constructor() { nodes.push(this); }
      connect(...a: unknown[]) { this.to.push(a); } disconnect() {} addEventListener() {} removeEventListener() {}
    });
    const ctx = { sampleRate: 48000, currentTime: 0, destination: {}, audioWorklet: { addModule: () => Promise.resolve() } } as unknown as AudioContext;
    const sink = new V2LiveSink(), guest = { connect: vi.fn() } as unknown as AudioNode;
    await sink.connect(ctx);
    expect(sink.connectExtra(guest, 'gast')).toBe(true);
    sink.disconnect(); // so baut die App nach einem Prozessorfehler neu auf
    await sink.connect(ctx);
    expect(nodes).toHaveLength(2);
    expect(nodes[1].to).toContainEqual([guest, 2]);
  });
});
