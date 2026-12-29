import { describe, expect, it, vi } from 'vitest';
import { SyntiHost, type DecodedSample, type SyntiHostDeps } from '../src/audio/syntiHost';
import { buildSyntiState } from '../src/core/instrument/synti/settings';
import type { SyntiMessage } from '../src/core/instrument/synti/syntiBank';

const flush = () => new Promise((r) => { setTimeout(r, 0); });
function setup(over: Partial<SyntiHostDeps> = {}) {
  const posted: SyntiMessage[] = [];
  const state = { canPlay: true, connected: false };
  const deps: SyntiHostDeps = {
    post: (m) => { posted.push(m); return true; },
    connect: vi.fn(async () => { state.connected = true; return true; }),
    isConnected: () => state.connected, canPlay: () => state.canPlay,
    decode: vi.fn(async (): Promise<DecodedSample | null> => ({ left: new Float32Array(4800).fill(0.5), right: null, sampleRate: 48000 })),
    ...over,
  };
  return { host: new SyntiHost(deps), posted, state, deps, kinds: () => posted.map((p) => p.kind) };
}
const withPad = (url: string, notes: number[] = Array(16).fill(60)) => buildSyntiState({
  synth: { patch: { layers: [{ source: 'va' }] }, notes }, sampler: { pads: { A: [{ url, name: 'x' }], B: [] } },
});

describe('SyntiHost', () => {
  it('baut den Ausgang erst beim Halter auf und schickt dann Tabellen, Pads, Klang, Muster und den dekodierten Klang', async () => {
    const { host, kinds, deps } = setup();
    host.apply(withPad('/a'), true);
    await flush();
    expect(deps.connect).not.toHaveBeenCalled();
    host.setOwned(true);
    await flush();
    expect(kinds()).toEqual(['tables', 'pads', 'patch', 'pattern', 'sample']);
    expect(host.sampleStatus('/a')).toBe('ready');
    expect(host.peaks('/a')?.[10]).toBeCloseTo(0.5);
  });

  it('schickt nur, was sich geändert hat, und lädt keinen Klang doppelt', async () => {
    const { host, posted, deps, kinds } = setup();
    host.apply(withPad('/a'), true);
    host.setOwned(true);
    await flush();
    posted.length = 0;
    host.apply(withPad('/a'), true);
    expect(posted).toEqual([]);
    host.apply(withPad('/a', Array(16).fill(62)), true);
    expect(kinds()).toEqual(['pattern']);
    expect(deps.decode).toHaveBeenCalledTimes(1);
    host.apply(withPad('/b'), true);
    await flush();
    expect(posted.filter((p) => p.kind === 'drop')).toEqual([{ kind: 'drop', id: '/a' }]);
    expect(host.sampleStatus('/b')).toBe('ready');
  });

  it('Abgabe und ■ beenden Muster und Stimmen; ohne Recht am Kanal läuft kein Muster', async () => {
    const { host, posted, state } = setup();
    const steps: number[] = [];
    host.onStep((s) => steps.push(s));
    host.apply(withPad('/a'), true);
    host.setOwned(true);
    await flush();
    posted.length = 0;
    host.apply(withPad('/a'), false);
    expect(posted).toEqual([{ kind: 'stop', kill: true }, { kind: 'pattern', pattern: null }]);
    expect(steps).toEqual([-1]);
    host.apply(withPad('/a'), true);
    posted.length = 0;
    state.canPlay = false;
    host.refresh();
    expect(posted).toEqual([{ kind: 'pattern', pattern: null }]);
    await host.noteOn(60);
    await host.pad(0);
    expect(posted).toHaveLength(1);
    state.canPlay = true;
    host.refresh();
    posted.length = 0;
    host.setOwned(false);
    expect(posted).toEqual([{ kind: 'pattern', pattern: null }, { kind: 'stop', kill: true }]);
  });

  it('ein neu aufgebauter Prozessor bekommt den ganzen Stand noch einmal', async () => {
    const { host, posted, kinds } = setup();
    host.apply(withPad('/a'), true);
    host.setOwned(true);
    await flush();
    posted.length = 0;
    host.resend();
    await flush();
    expect(kinds()).toEqual(['tables', 'pads', 'patch', 'pattern', 'sample']);
  });

  it('ein nicht ladbarer Klang wird gemeldet statt still zu fehlen', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { host, posted } = setup({ decode: async () => null });
    const seen = vi.fn();
    host.subscribe(seen);
    host.apply(withPad('/kaputt'), true);
    host.setOwned(true);
    await flush();
    expect(host.sampleStatus('/kaputt')).toBe('failed');
    expect(seen).toHaveBeenCalled();
    expect(posted.some((p) => p.kind === 'sample')).toBe(false);
    warn.mockRestore();
  });

  it('begrenzt sehr lange Klänge auf 120 s', async () => {
    const { host, posted } = setup({ decode: async () => ({ left: new Float32Array(130 * 8000), right: null, sampleRate: 8000 }) });
    host.apply(withPad('/lang'), true);
    host.setOwned(true);
    await flush();
    const m = posted.find((p): p is Extract<SyntiMessage, { kind: 'sample' }> => p.kind === 'sample');
    expect(m!.sample.left[0].length).toBeLessThanOrEqual(120 * 8000 + 16);
  });
});
