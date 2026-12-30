/**
 * Stille Leitungen und stehende Pegel kosten keine Rechenzeit mehr (16 Leitungen im Monitor).
 * Die Abkürzungen dürfen kein Sample ändern: hier gegen die ausgeschriebene Rechnung geprüft.
 */
import { describe, expect, it } from 'vitest';
import { AudioParameter } from '../src/core/audio/AudioGraph';
import { GainNode, MasterSumNode, StereoSumNode } from '../src/core/audio/nodes/basicNodes';
import { V2_CHANNELS, type V2Channel } from '../src/core/audio/V2StudioGraph';
import { planClubSpeakers } from '../src/core/spatial/v2/clubPlanner';
import { V2PreStereoSpatialBus, type SpatialTapSource } from '../src/core/spatial/v2/v2PreStereoSpatialBus';

const N = 128, SR = 48_000;
const ctx = { sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: 0 };
const noise = (seed: number) => Float32Array.from({ length: N }, (_, i) => Math.sin(seed * 12.9898 + i * 78.233) * 0.4);

describe('Abkürzungen für Stille und stehende Pegel sind bitgleich', () => {
  it('GainNode: Rampe, Stillstand und erneute Rampe wie je Sample gerechnet', () => {
    const node = new GainNode('g', 0.3), ref = new AudioParameter('r', 0, 4, 0.3);
    let settled = 0;
    for (let b = 0; b < 400; b++) {
      const target = b < 100 ? 0.3 : b < 250 ? 1.1 : 0;
      node.gain.setValue(target); ref.setValue(target);
      const input = [noise(b), noise(b + 0.5)];
      node.inputs[0].connections[0] = { buffer: input } as never;
      if (Number.isFinite(node.gain.settled(SR))) settled++;
      node.process(ctx);
      const want = [new Float32Array(N), new Float32Array(N)];
      for (let i = 0; i < N; i++) { const g = ref.nextSmoothed(SR); want[0][i] = input[0][i] * g; want[1][i] = input[1][i] * g; }
      expect(node.outputs[0].buffer).toEqual(want);
    }
    expect(settled).toBeGreaterThan(90); // die Abkürzung greift wirklich
  });

  it('Summen: stille Eingänge ändern nichts, ein einzelnes Sample oder NaN wird nicht übergangen', () => {
    const last = new Float32Array(N); last[N - 1] = 0.25;
    const bad = new Float32Array(N); bad[3] = NaN;
    for (const make of [() => new MasterSumNode('m', 4), () => new StereoSumNode('s', 4)]) {
      const node = make(), tone = noise(1);
      [[new Float32Array(N)], [tone, new Float32Array(N)], [last], [bad]].forEach((buffer, i) => { node.inputs[i].connections[0] = { buffer } as never; });
      node.process(ctx);
      const [l, r] = node.outputs[0].buffer!;
      for (let i = 0; i < N; i++) {
        expect(l[i]).toBe(i === 3 ? 0 : Math.fround(tone[i] + last[i]));
        expect(r[i]).toBe(i === 3 ? 0 : last[i]);
      }
    }
  });

  it('Raum-Bus: eine Quelle, die in der Stille wandert, setzt genau an ihrem Platz ein', () => {
    const plan = planClubSpeakers({ widthM: 8, depthM: 8, satellites: 16 });
    const run = (silentAs: number) => {
      const bus = new V2PreStereoSpatialBus(plan), buffers = new Map<V2Channel, Float32Array>(V2_CHANNELS.map((c) => [c, new Float32Array(N)]));
      const taps = new Map(V2_CHANNELS.map((c) => [c, { outputs: [{ get buffer() { return [buffers.get(c)!]; } }] }] as const));
      const studio = { monitorPlan: { mainMonitorGain: 1, cueGain: 1 }, gains: taps, cueGains: new Map() } as unknown as SpatialTapSource;
      const out: Float32Array[][] = [];
      for (let b = 0; b < 60; b++) {
        bus.setTrackPosition('channel3', { x: 3 * Math.cos(b / 7), y: 3 * Math.sin(b / 7) });
        // Klingt abwechselnd; „still“ ist einmal echte Null, einmal ein unhörbar kleiner Wert (geht den vollen Weg).
        buffers.set('channel3', b % 10 < 4 ? noise(b) : new Float32Array(N).fill(silentAs));
        out.push(bus.renderFromProcessedGraph(studio, N).map((c) => c.slice()));
      }
      return out;
    };
    const quick = run(0), full = run(1e-30);
    quick.forEach((block, b) => block.forEach((c, k) => c.forEach((v, i) => { if (Math.abs(v - full[b][k][i]) > 1e-12) throw new Error(`Block ${b}, Lautsprecher ${k}, Sample ${i}: ${v} statt ${full[b][k][i]}`); })));
    expect(quick.some((block) => block.some((c) => c.some((v) => v !== 0)))).toBe(true);
  });
});
