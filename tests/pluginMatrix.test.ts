import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IAudioBackend } from '../src/core/interfaces';
import { CANONICAL_PLUGIN_IDS, createPluginAdapters } from '../src/plugins/adapters';
import type {
  CanonicalPluginId, PluginAudioBlock, PluginInterface, PluginParameterValue, PluginRuntimeContext, PluginSnapshot,
} from '../src/plugins/plugin_interface';

/**
 * Testplan Plugins: eine Tabelle über alle 16 echten Adapter.
 * Vertrag, OFF-Bypass, Snapshot/Restore, Unsinnswerte, Blockgrößen, Kanäle, Raten.
 * Die Serverseite (Locks, Delegation) prüft `pluginLockMatrix.test.ts`.
 */

/** Audio-Backend ohne Wirkung: jede Methode ist da und tut nichts. */
const silentAudio = (): IAudioBackend => new Proxy({ id: 'test' } as Record<string, unknown>, {
  get: (target, name) => (name === 'then' ? undefined : target[name as string] ?? (() => undefined)),
}) as unknown as IAudioBackend;

const context = (overrides: Partial<PluginRuntimeContext> = {}): PluginRuntimeContext => ({
  audio: silentAudio(), userId: 'user-a', requestLock: () => true, releaseLock: () => undefined,
  isLockedByOther: () => false, log: () => undefined, ...overrides,
});

/** Je Plugin hörbar wirkende Werte im Block; leer = keine Blockbearbeitung (Quelle, Bibliothek, Recorder). */
const AUDIBLE: Record<CanonicalPluginId, Record<string, number | string | boolean>> = {
  mixer: { gain: 0.5, pan: 0.4 }, drop: {}, song: {}, effect: { bits: 4, wet: 0.7 },
  syntisampler: { gain: 0.5, velocity: 0.8 }, drumsampler: { gain: 0.5, velocity: 0.8 },
  instru: {}, biblio: {}, voice: {}, sound: {}, stem: {}, spatial: { pan: 0.4, width: 1.5 },
  eq: { gain3: 6, gain8: -4, type3: 'peaking' }, dsp: { cutoff: 900, resonance: 0.4, drive: 0.3 },
  master: { gain: 1.4, limiter_threshold: -3 }, record: {},
};
const SUITE = {
  sat: { on: true, drive: 6, mix: 1 }, comp: { on: true, threshold: -30, ratio: 4 },
  limiter: { on: true, gain: 6, ceiling: -6 }, filters: [{ type: 'peaking', freq: 800, gain: 9, q: 1 }],
};
const WITH_SUITE: readonly CanonicalPluginId[] = ['dsp', 'master'];

const signal = (frames: number, channels = 2, sampleRate = 48000, offset = 0): PluginAudioBlock => ({
  channels: Array.from({ length: channels }, (_, c) => Float32Array.from({ length: frames }, (_v, i) => 0.6 * Math.sin((2 * Math.PI * (220 + 90 * c) * (i + offset)) / sampleRate))),
  sampleRate, timestamp: offset / sampleRate, frameCount: frames,
});
const copy = (b: PluginAudioBlock): PluginAudioBlock => ({ ...b, channels: b.channels.map((c) => c.slice()) });
const allFinite = (b: PluginAudioBlock): boolean => b.channels.every((c) => c.every(Number.isFinite));
const peak = (b: PluginAudioBlock): number => Math.max(0, ...b.channels.map((c) => c.reduce((m, v) => Math.max(m, Math.abs(v)), 0)));

/** Mehrere Blöcke hintereinander, als ein Signal je Kanal. */
function render(adapter: PluginInterface, blocks = 8, frames = 256): number[][] {
  const out: number[][] = [[], []];
  for (let b = 0; b < blocks; b++) adapter.process(signal(frames, 2, 48000, b * frames)).channels.forEach((c, i) => out[i].push(...c));
  return out;
}

/** Größter Abstand zweier Signale; NaN zählt als unendlich. 0 = bitgleich. */
const maxDiff = (a: number[][], b: number[][]): number => {
  let worst = a.length === b.length && a.every((c, i) => c.length === b[i].length) ? 0 : Infinity;
  if (worst === 0) a.forEach((c, i) => c.forEach((v, n) => { const d = Object.is(v, b[i][n]) || v === b[i][n] ? 0 : Math.abs(v - b[i][n]); worst = Math.max(worst, Number.isNaN(v) || Number.isNaN(d) ? Infinity : d); }));
  return worst;
};

const create = (id: CanonicalPluginId): PluginInterface => createPluginAdapters()[id];
async function ready(id: CanonicalPluginId, ctx = context()): Promise<PluginInterface> {
  const adapter = create(id);
  await adapter.initialize(ctx);
  adapter.setState('PRO');
  return adapter;
}
const setAll = (adapter: PluginInterface, values: Record<string, number | string | boolean>): void => {
  for (const [name, value] of Object.entries(values)) adapter.setParameter({ name, value });
};

afterEach(() => { vi.restoreAllMocks(); });

describe.each(CANONICAL_PLUGIN_IDS)('%s', (id) => {
  it('Vertrag: vor initialize und nach dispose sicher, dispose wiederholbar', async () => {
    const adapter = create(id);
    expect(adapter.manifest.id).toBe(id);
    expect(adapter.state).toBe('OFF');
    // Vor initialize gibt es keine Lock-Auskunft: Parameter ändern nichts, Unbekanntes wird abgelehnt.
    adapter.setParameter({ name: 'gain', value: 0 });
    expect(adapter.snapshot().parameters.gain).toBeUndefined();
    await expect(adapter.handleCommand({ name: 'gibt-es-nicht' })).rejects.toThrow(/Unsupported command/);
    expect(adapter.process(signal(64)).channels).toHaveLength(2);

    await adapter.initialize(context());
    await expect(adapter.handleCommand({ name: 'gibt-es-nicht' })).rejects.toThrow(/Unsupported command/);
    await adapter.dispose();
    await adapter.dispose();
    expect(() => adapter.setState('PRO')).toThrow(/disposed/);
    expect(() => adapter.setParameter({ name: 'gain', value: 1 })).toThrow(/disposed/);
    expect(() => adapter.process(signal(64))).toThrow(/disposed/);
    expect(() => adapter.restore({ pluginId: id, state: 'PRO', parameters: {} })).toThrow(/disposed/);
    await expect(adapter.initialize(context())).rejects.toThrow(/disposed/);
    await expect(adapter.handleCommand({ name: 'trigger' })).rejects.toThrow(/disposed/);
  });

  it('fremder Halter: weder Parameter noch Kommando wirken', async () => {
    const adapter = await ready(id, context({ isLockedByOther: () => true }));
    const before = JSON.stringify(adapter.snapshot());
    setAll(adapter, { gain: 0, bypass: 1, ...AUDIBLE[id] });
    expect(JSON.stringify(adapter.snapshot())).toBe(before);
    await expect(adapter.handleCommand({ name: 'trigger' })).rejects.toThrow(/locked/);
  });

  it('OFF ist bitgleich, auch mit gesetzten Werten und nach Umschalten im Betrieb', async () => {
    const adapter = await ready(id);
    setAll(adapter, AUDIBLE[id]);
    const states = ['PRO', 'OFF', 'AUTO_AI', 'OFF', 'PRO', 'AUTO_AI', 'OFF'] as const;
    states.forEach((state, i) => {
      adapter.setState(state);
      for (let b = 0; b < 3; b++) {
        const input = signal(128, 2, 48000, (i * 3 + b) * 128);
        const expected = copy(input);
        const out = adapter.process(input);
        expect(allFinite(out)).toBe(true);
        expect(peak(out)).toBeLessThan(4);
        if (state === 'OFF') expect(out.channels).toEqual(expected.channels);
      }
    });
  });

  it('Neutralstellung verändert den Klang nicht; gesetzte Werte wirken', async () => {
    const neutral = await ready(id);
    const dry = render(create(id));
    // masterMONK verzögert um den Lookahead und hält Ceiling −1 dB: bei 0,6 Spitze nur verzögert.
    const delay = id === 'master' ? neutral.manifest.latencySamples : 0;
    const out = render(neutral);
    if (delay === 0) expect(maxDiff(out, dry)).toBe(0);
    else for (let c = 0; c < 2; c++) for (let i = delay; i < out[c].length; i++) expect(out[c][i]).toBeCloseTo(dry[c][i - delay], 5);
    if (Object.keys(AUDIBLE[id]).length === 0) return;
    const changed = await ready(id);
    setAll(changed, AUDIBLE[id]);
    expect(maxDiff(render(changed), out)).toBeGreaterThan(0.01);
  });

  it('bypass 0…1 blendet von bearbeitet nach trocken', async () => {
    const at = async (bypass?: PluginParameterValue['value']) => {
      const adapter = await ready(id);
      setAll(adapter, AUDIBLE[id]);
      if (bypass !== undefined) adapter.setParameter({ name: 'bypass', value: bypass });
      return render(adapter);
    };
    const [wet, quarter, full] = [await at(0), await at(0.25), await at(1)];
    expect(maxDiff(quarter, wet.map((ch, c) => ch.map((v, i) => v * 0.75 + full[c][i] * 0.25)))).toBeLessThan(1e-5);
    // Unsinn im Bypass heißt „kein Bypass“, nie NaN.
    for (const bad of [Number.NaN, 'abc', Number.NEGATIVE_INFINITY]) expect(maxDiff(await at(bad), wet), String(bad)).toBe(0);
  });

  it('snapshot → restore: gleicher Stand, gleicher Klang', async () => {
    const source = create(id);
    await source.initialize(context());
    source.restore({
      pluginId: id, state: 'PRO', parameters: AUDIBLE[id], ...(WITH_SUITE.includes(id) ? { data: { suite: SUITE } } : {}),
    });
    const snapshot = JSON.parse(JSON.stringify(source.snapshot())) as PluginSnapshot;
    const copyOf = create(id);
    copyOf.restore(snapshot);
    expect(copyOf.state).toBe('PRO');
    expect(copyOf.snapshot()).toEqual(source.snapshot());
    expect(maxDiff(render(copyOf), render(source))).toBe(0);
  });

  it('fremde oder kaputte Snapshots richten nichts an', async () => {
    const adapter = await ready(id);
    setAll(adapter, AUDIBLE[id]);
    const before = JSON.stringify(adapter.snapshot());
    const other = CANONICAL_PLUGIN_IDS.find((x) => x !== id)!;
    const broken = [
      null, undefined, 'kaputt', { pluginId: other, state: 'OFF', parameters: {} },
      { pluginId: id, state: 'STBY', parameters: {} }, { pluginId: id, state: 'PRO', parameters: null },
      { pluginId: id, state: 'PRO', parameters: [1, 2] }, { pluginId: id, state: 'PRO' },
    ];
    for (const snapshot of broken) {
      expect(() => adapter.restore(snapshot as unknown as PluginSnapshot)).toThrow(/Snapshot/);
      expect(JSON.stringify(adapter.snapshot())).toBe(before);
    }
    // Passender Umschlag, unbrauchbare Werte: angenommen, aber hörbar harmlos.
    adapter.restore({
      pluginId: id, state: 'PRO', data: { suite: { sat: 7, filters: [null, { type: 'x' }] } },
      parameters: { gain: null, pan: {}, bits: 'viel', cutoff: [], bypass: 'x' } as unknown as PluginSnapshot['parameters'],
    });
    expect(allFinite(adapter.process(signal(256)))).toBe(true);
  });

  it('Unsinnswerte: endlich, begrenzt und danach wieder normal', async () => {
    const names = [...new Set([...Object.keys(AUDIBLE[id]), 'gain', 'pan', 'gain:0', 'pan:0', 'velocity', 'bypass', 'oversampling', 'attack', 'release',
      'target_loudness', 'loudness_follow', 'q3', 'slope3', 'channel3', 'preamp', 'design', '__proto__', 'constructor', 'gibt:es:nicht', ''])];
    const values = [Number.NaN, Infinity, -Infinity, 1e308, -1e308, 5e-324, '', 'abc', true, null, undefined, {}, []];
    const adapter = await ready(id);
    for (const name of names) for (const value of values) {
      adapter.setParameter({ name, value } as unknown as PluginParameterValue);
      const out = adapter.process(signal(32));
      if (!allFinite(out) || peak(out) > 40) throw new Error(`${id}.${name} = ${String(value)}: Ausgang ungültig (Spitze ${peak(out)})`);
    }
    expect(({} as Record<string, unknown>).gain).toBeUndefined();
  });

  it.each<Record<string, number>>([{}, { drive: 0 }, { oversampling: 1 }])('ein NaN/Infinity im Eingang vergiftet die folgenden Blöcke nicht (%o)', async (extra) => {
    const adapter = await ready(id);
    setAll(adapter, { ...AUDIBLE[id], ...extra });
    const bad = signal(128);
    bad.channels[0][5] = Number.NaN;
    bad.channels[1][9] = Infinity;
    adapter.process(bad);
    let out = adapter.process(signal(512));
    for (let b = 0; b < 4; b++) out = adapter.process(signal(512, 2, 48000, b * 512));
    expect(allFinite(out)).toBe(true);
    expect(peak(out)).toBeGreaterThan(0.05);
  });

  it('Blockgrößen, Mono/Stereo/Mehrkanal und Raten', async () => {
    for (const rate of [44100, 48000, 96000]) for (const channels of [0, 1, 2, 6]) {
      const adapter = await ready(id);
      setAll(adapter, AUDIBLE[id]);
      let loudest = 0, offset = 0;
      for (const frames of [0, 1, 17, 128, 441, 1024, 4096, 128]) {
        const input = signal(frames, channels, rate, offset);
        offset += frames;
        const out = adapter.process(input);
        expect(out.channels.map((c) => c.length)).toEqual(Array(channels).fill(frames));
        expect(allFinite(out)).toBe(true);
        loudest = Math.max(loudest, peak(out));
      }
      if (channels > 0) expect(loudest, `${rate} Hz, ${channels} Kanäle: stumm`).toBeGreaterThan(0.05);
    }
  });
});

it('mixer: gain:<n> wirkt nur auf den genannten Blockkanal', async () => {
  const adapter = await ready('mixer');
  setAll(adapter, { 'gain:1': 0.5 });
  const input = signal(64);
  const expected = copy(input);
  const out = adapter.process(input);
  expect(out.channels[0]).toEqual(expected.channels[0]);
  expect(out.channels[1][20]).toBeCloseTo(expected.channels[1][20] * 0.5, 6);
});
