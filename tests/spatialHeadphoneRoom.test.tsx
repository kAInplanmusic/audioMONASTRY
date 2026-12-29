// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import * as hdf5 from 'jsfive';
import { hrirSetFromSofa, type SofaSource } from '../src/core/spatial/v2/hrir/sofaHrirSet';
import { hrirForAzimuthInto } from '../src/core/spatial/v2/hrir/hrirSet';
import { BinauralHrirConvolver } from '../src/core/spatial/v2/hrir/binauralHrirConvolver';
import { distanceGains, MonitorRoomStage } from '../src/core/spatial/v2/monitorRoom';
import { planClubSpeakers } from '../src/core/spatial/v2/clubPlanner';
import { assignSpatialOutputChannels } from '../src/core/spatial/v2/channelMapping';
import { VirtualBinauralMonitorProcessor } from '../src/audio/worklets/virtualBinauralMonitorProcessor';
import { getBinauralMonitorSettings, loadHeadProfile, setBinauralMonitorSettings } from '../src/audio/spatial/binauralMonitorSettings';
import { BinauralMonitorControl } from '../src/components/am/BinauralMonitorControl';

const bytes = readFileSync('tests/fixtures/hrir-test.sofa');
const data = (): ArrayBuffer => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
const sofa = (): SofaSource => new hdf5.File(data(), 'test') as unknown as SofaSource;
/** Datei mit ersetzten Teilen. */
const altered = (patch: Record<string, unknown>, attrs: Record<string, unknown> = {}): SofaSource => {
  const base = sofa();
  return { keys: [...new Set([...base.keys, ...Object.keys(patch)])], attrs: { ...base.attrs, ...attrs }, get: (n) => patch[n] ?? base.get(n) };
};
const energy = (x: ArrayLike<number>): number => Array.from(x).reduce((a, v) => a + v * v, 0);
const peakAt = (x: Float32Array): number => { let i = 0; x.forEach((v, k) => { if (Math.abs(v) > Math.abs(x[i])) i = k; }); return i; };
const plan = (n: 12 | 16 | 24 | 32 = 12) => assignSpatialOutputChannels(planClubSpeakers({ widthM: 8, depthM: 6, satellites: n, subwoofers: 0 }));

afterEach(() => { cleanup(); setBinauralMonitorSettings({ enabled: false, room: 0, head: null }); });

describe('Eigenes Kopfprofil (SOFA)', () => {
  it('liest die Messung auf Ohrhöhe, tauscht links/rechts nicht und normiert den Pegel', () => {
    for (const rate of [44100, 48000, 96000]) {
      const set = hrirSetFromSofa(sofa(), rate);
      expect(set).toMatchObject({ sampleRate: rate, fullCircle: true, stepDeg: 5, taps: Math.ceil(256 / 48000 * rate) });
      expect(set.kernels).toHaveLength(72);
      expect(set.kernels.reduce((a, [l, r]) => a + energy(l) + energy(r), 0) / 144).toBeCloseTo(1, 5);
      const l = new Float32Array(set.taps), r = new Float32Array(set.taps);
      // Schall von rechts (+90° im Studio): rechtes Ohr lauter und früher.
      hrirForAzimuthInto(set, 90, l, r);
      expect(energy(r)).toBeGreaterThan(4 * energy(l));
      expect((peakAt(l) - peakAt(r)) / rate * 44100).toBeCloseTo(24, 0);
      hrirForAzimuthInto(set, -90, l, r);
      expect(energy(l)).toBeGreaterThan(4 * energy(r));
      // Gemeinsamer Vorlauf ist weg: das nahe Ohr kommt innerhalb von 0,5 ms.
      expect(peakAt(l) / rate).toBeLessThan(0.0005);
    }
  });

  it('mittelt zwischen zwei Messrichtungen Ankunft und Verlauf getrennt (kein Kammfilter)', () => {
    const set = hrirSetFromSofa(sofa(), 44100);
    // Raster 15°, 5° und 10° liegen dazwischen: ein klarer Impuls, nicht zwei halbe.
    const near = set.kernels[1][1], measured = set.kernels[0][1];
    expect(Math.max(...near) / Math.max(...measured)).toBeGreaterThan(0.9);
    expect(set.kernels[1][0].filter((v) => v > 0.3 * Math.max(...set.kernels[1][0]))).toHaveLength(1);
  });

  it('weist Unbrauchbares mit Grund ab', () => {
    const raw = sofa().get('SourcePosition') as { shape: number[]; value: number[]; attrs: object };
    const pos = { shape: raw.shape, value: raw.value, attrs: raw.attrs };
    expect(() => hrirSetFromSofa({ keys: ['Daten'], attrs: {}, get: () => null }, 48000)).toThrow('keine SOFA-Datei');
    expect(() => hrirSetFromSofa(altered({}, { Conventions: 'x' }), 48000)).toThrow('keine SOFA-Datei');
    expect(() => hrirSetFromSofa(altered({}, { DataType: 'TF' }), 48000)).toThrow('FIR');
    expect(() => hrirSetFromSofa(altered({ 'Data.IR': { shape: [72, 1, 96], value: new Float64Array(72 * 96), attrs: {} } }), 48000)).toThrow('zwei Ohren');
    expect(() => hrirSetFromSofa(altered({ SourcePosition: { ...pos, value: pos.value.map((v, i) => (i % 3 === 1 ? 40 : v)) } }), 48000)).toThrow('Ohrhöhe');
    expect(() => hrirSetFromSofa(altered({ SourcePosition: { ...pos, value: pos.value.map((v, i) => (i % 3 === 0 ? v / 2 : v)) } }), 48000)).toThrow('fehlen');
    expect(() => hrirSetFromSofa(altered({ 'Data.IR': { shape: [72, 2, 96], value: new Float64Array(72 * 2 * 96).fill(NaN), attrs: {} } }), 48000)).toThrow('ungültige');
  });

  it('vertauschte Empfänger und Kugelkoordinaten als x/y/z werden richtig gelesen', () => {
    const l = new Float32Array(256), r = new Float32Array(256);
    const swapped = altered({ ReceiverPosition: { shape: [2, 3, 1], value: [0, -0.09, 0, 0, 0.09, 0], attrs: { Type: 'cartesian' } } });
    hrirForAzimuthInto(hrirSetFromSofa(swapped, 48000), 90, l, r);
    expect(energy(l)).toBeGreaterThan(4 * energy(r));
    const pos = sofa().get('SourcePosition') as { shape: number[]; value: number[] };
    const xyz: number[] = [];
    for (let i = 0; i < pos.shape[0]; i++) {
      const [az, el, d] = [pos.value[i * 3] * Math.PI / 180, pos.value[i * 3 + 1] * Math.PI / 180, pos.value[i * 3 + 2]];
      xyz.push(d * Math.cos(el) * Math.cos(az), d * Math.cos(el) * Math.sin(az), d * Math.sin(el));
    }
    const cart = hrirSetFromSofa(altered({ SourcePosition: { shape: pos.shape, value: xyz, attrs: { Type: 'cartesian' } } }), 48000);
    const ref = hrirSetFromSofa(sofa(), 48000);
    cart.kernels.forEach((k, i) => expect(Math.abs(energy(k[0]) - energy(ref.kernels[i][0]))).toBeLessThan(1e-6));
  });

  it('kommt ohne die allgemeinen Angaben aus (große öffentliche Dateien)', () => {
    const base = sofa();
    const set = hrirSetFromSofa({ keys: base.keys, attrs: {}, get: (n) => base.get(n) }, 48000);
    expect(set.kernels).toHaveLength(72);
  });

  it('lädt über die Oberfläche; eine kaputte Datei ändert nichts', async () => {
    render(<BinauralMonitorControl />);
    fireEvent.click(screen.getByLabelText('Kopfhörer 3D (Binaural)'));
    await expect(loadHeadProfile('x.sofa', new ArrayBuffer(100))).rejects.toThrow('keine SOFA-Datei');
    expect(getBinauralMonitorSettings().head).toBeNull();
    await loadHeadProfile('mein-kopf.sofa', data());
    const button = await waitFor(() => screen.getByRole('button', { name: 'Kopfprofil mein-kopf.sofa entfernen' }));
    fireEvent.click(button);
    expect(getBinauralMonitorSettings()).toMatchObject({ head: null, headName: null });
    fireEvent.change(screen.getByLabelText('Raumanteil im Kopfhörer'), { target: { value: '0.4' } });
    expect(getBinauralMonitorSettings().room).toBe(0.4);
  });
});

describe('Raumanteil im Kopfhörer', () => {
  it('Entfernung: nah lauter als fern, Gesamtleistung gleich, bei 0 unverändert', () => {
    const p = assignSpatialOutputChannels(planClubSpeakers({ widthM: 8, depthM: 6, satellites: 12, subwoofers: 0, listenerM: { x: 2, y: 0 } }));
    expect(distanceGains(p, 0).every((g) => g === 1)).toBe(true);
    const full = distanceGains(p, 1);
    expect(full.reduce((a, g) => a + g * g, 0) / full.length).toBeCloseTo(1, 6);
    const near = p.satellites.reduce((a, s, i) => (s.distanceM < p.satellites[a].distanceM ? i : a), 0);
    const far = p.satellites.reduce((a, s, i) => (s.distanceM > p.satellites[a].distanceM ? i : a), 0);
    expect(full[near] / full[far]).toBeCloseTo(p.satellites[far].distanceM / Math.max(0.5, p.satellites[near].distanceM), 4);
  });

  const run = (stage: MonitorRoomStage, blocks: number, feed: (block: number, input: Float32Array[]) => void) => {
    const input = Array.from({ length: stage.channels }, () => new Float32Array(128));
    const L: number[] = [], R: number[] = [];
    for (let b = 0; b < blocks; b++) {
      input.forEach((x) => x.fill(0)); feed(b, input);
      const l = new Float32Array(128), r = new Float32Array(128);
      stage.addInto(input, l, r, 128); L.push(...l); R.push(...r);
    }
    return { L, R };
  };

  it('Impuls: erst Reflexionen zur berechneten Zeit, dann Nachhall, der ausklingt', () => {
    const p = plan(), stage = new MonitorRoomStage(12, 48000);
    stage.configure(p, 0); stage.setAmount(1);
    run(stage, 20, () => {});
    const { L, R } = run(stage, 700, (b, input) => { if (b === 0) input[0][0] = 1; });
    const s = p.satellites.find((x) => x.outputChannel === 0)!;
    const direct = Math.hypot(s.positionM.x, s.positionM.y);
    const images = [[8 - s.positionM.x, s.positionM.y], [-8 - s.positionM.x, s.positionM.y], [s.positionM.x, 6 - s.positionM.y], [s.positionM.x, -6 - s.positionM.y]];
    const first = Math.min(...images.map(([x, y]) => Math.hypot(x, y) - direct)) / 343.2 * 48000;
    const start = Math.min(L.findIndex((v) => Math.abs(v) > 1e-3), R.findIndex((v) => Math.abs(v) > 1e-3));
    expect(Math.abs(start - Math.max(1, Math.round(first)))).toBeLessThanOrEqual(1);
    const early = energy(L.slice(4800, 9600)), later = energy(L.slice(48000, 52800));
    expect(early).toBeGreaterThan(0);
    expect(later).toBeLessThan(early * 1e-4);
    expect([...L, ...R].every(Number.isFinite)).toBe(true);
  });

  it('bleibt bei lautem Dauerton begrenzt, kommt ohne NaN durch und regelt ohne Sprung', () => {
    const stage = new MonitorRoomStage(32, 48000);
    stage.configure(plan(32), 0);
    let phase = 0;
    const sine = (_b: number, input: Float32Array[]) => { for (let n = 0; n < 128; n++) { const v = 0.5 * Math.sin(2 * Math.PI * 300 * phase++ / 48000); for (const x of input) x[n] = v; } };
    expect(energy(run(stage, 5, sine).L)).toBe(0);
    stage.setAmount(1);
    const on = run(stage, 1200, sine).L;
    expect(Math.max(...on.slice(-4800).map(Math.abs))).toBeLessThan(20);
    const steady = Math.max(...on.slice(-4800).map((v, i, a) => (i ? Math.abs(v - a[i - 1]) : 0)));
    stage.configure(plan(32), 120);
    const change = run(stage, 60, sine).L;
    expect(Math.max(...change.map((v, i, a) => (i ? Math.abs(v - a[i - 1]) : 0)))).toBeLessThan(steady * 1.6);
    stage.setAmount(0);
    expect(energy(run(stage, 60, sine).L.slice(-128))).toBe(0);
    // Nach der Pause kommt kein alter Klang zurück.
    stage.setAmount(1);
    expect(energy(run(stage, 100, () => {}).L)).toBeLessThan(1e-12);
    const { L } = run(stage, 20, (_b, input) => input[3].fill(NaN));
    expect(L.every(Number.isFinite)).toBe(true);
  });
});

describe('Stille Lautsprecher werden übersprungen', () => {
  it('Faltung und Raum klingen gleich, wenn Kanäle verstummen und wiederkommen', () => {
    // Vergleich: dieselben Kanäle, aber ein unhörbar kleiner Wert verhindert das Überspringen.
    const make = () => { const conv = new BinauralHrirConvolver(12, 48000, 128, { hrirSet: hrirSetFromSofa(sofa(), 48000) }); conv.setDirections(Array.from({ length: 12 }, (_, i) => i * 30), new Array(12).fill(0.3), true);
      const room = new MonitorRoomStage(12, 48000); room.configure(plan(), 0); room.setAmount(1); return { conv, room }; };
    const a = make(), b = make();
    let worst = 0, loud = 0;
    for (let block = 0; block < 500; block++) {
      const on = (c: number) => (block + c * 7) % 160 < 20;
      const input = Array.from({ length: 12 }, (_, c) => new Float32Array(128).map((_v, n) => (on(c) ? 0.3 * Math.sin((block * 128 + n) * 0.03 * (c + 1)) : 0)));
      const kept = input.map((x) => x.map((v) => v || 1e-30));
      const out = [a, b].map(({ conv, room }, i) => { const y = conv.process(i ? kept : input).map((x) => x.slice()); room.addInto(i ? kept : input, y[0], y[1], 128); return y; });
      for (let n = 0; n < 128; n++) { worst = Math.max(worst, Math.abs(out[0][0][n] - out[1][0][n]), Math.abs(out[0][1][n] - out[1][1][n])); loud = Math.max(loud, Math.abs(out[0][0][n])); }
    }
    expect(loud).toBeGreaterThan(0.05);
    expect(worst).toBeLessThan(1e-6);
  });
});

describe('Worklet: Profil und Raum im laufenden Betrieb', () => {
  it('wechselt klickfrei und lässt den Bypass bitgleich', () => {
    const make = () => { const p = new VirtualBinauralMonitorProcessor() as unknown as { port: { onmessage: (e: unknown) => void; postMessage: (m: { type: string }) => void }; process: (i: Float32Array[][], o: Float32Array[][]) => boolean };
      const sent: { type: string }[] = []; p.port.postMessage = (m) => { sent.push(m); };
      const send = (d: object) => p.port.onmessage({ data: d }); send({ type: 'configure', plan: plan() }); return { p, send, sent }; };
    const a = make(), b = make();
    let phase = 0;
    const step = (targets: ReturnType<typeof make>[]) => {
      const inputs = Array.from({ length: 12 }, (_, c) => [new Float32Array(128).map((_v, n) => 0.2 * Math.sin((phase + n) * 0.05 + c))]); phase += 128;
      return targets.map(({ p }) => { const out = [[new Float32Array(128), new Float32Array(128)]]; p.process(inputs, out); return out[0]; });
    };
    a.send({ type: 'monitor-room', amount: 1 });
    a.send({ type: 'head-profile', set: hrirSetFromSofa(sofa(), 48000) });
    for (let i = 0; i < 20; i++) { const [x, y] = step([a, b]); expect(Array.from(x[0])).toEqual(Array.from(y[0])); }
    a.send({ type: 'binaural', enabled: true });
    const jumps = (blocks: number) => { let last = NaN, max = 0; for (let i = 0; i < blocks; i++) { const [[l]] = step([a]); for (const v of l) { if (!Number.isNaN(last)) max = Math.max(max, Math.abs(v - last)); last = v; } } return max; };
    jumps(100);
    const steady = jumps(100);
    a.send({ type: 'head-profile', set: null });
    expect(jumps(100)).toBeLessThan(steady * 2);
    a.send({ type: 'monitor-room', amount: 0 });
    expect(jumps(100)).toBeLessThan(steady * 2);
    a.send({ type: 'head-profile', set: { ...hrirSetFromSofa(sofa(), 44100) } });
    expect(a.sent.some((m) => m.type === 'head-profile-error')).toBe(true);
  });

  it('32 Kanäle mit eigenem Kopf und Raum bleiben weit unter Echtzeit', () => {
    const conv = new BinauralHrirConvolver(32, 48000, 128, { hrirSet: hrirSetFromSofa(sofa(), 48000) });
    const p = plan(32), stage = new MonitorRoomStage(32, 48000);
    conv.setDirections(new Array(32).fill(0).map((_, i) => i * 11), new Array(32).fill(0.17), true);
    stage.configure(p, 0); stage.setAmount(1);
    const input = Array.from({ length: 32 }, (_, c) => new Float32Array(128).map((_v, n) => Math.sin(n + c)));
    const once = () => { const [l, r] = conv.process(input); stage.addInto(input, l, r, 128); };
    for (let i = 0; i < 300; i++) once();
    const t0 = performance.now(); for (let i = 0; i < 1000; i++) once();
    const load = (performance.now() - t0) / 1000 / (128 / 48);
    console.info(`Last ${(load * 100).toFixed(1)} %`);
    expect(load).toBeLessThan(0.8);
  });
});
