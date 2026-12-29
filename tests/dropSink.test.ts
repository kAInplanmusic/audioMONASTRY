// @vitest-environment node
/**
 * dropMONK am Ausgang des echten V2-Prozessors: gemessen wird, was der Kanal in den Backend-Main
 * liefert (Quell-Abgriff) und was der Monitor hört (Ausgang) – beides aus denselben Blöcken.
 */
import { beforeAll, expect, it } from 'vitest';
import { BackendMainSourceRing } from '../src/core/audio/backendMainSourceTap';
import { renderPad, renderSplit, type Pcm } from '../src/core/drop/dropRender';
import type { V2Channel } from '../src/core/audio/V2StudioGraph';

const SR = 48_000, Q = 128;
type Node = { port: { onmessage: ((e: { data: Record<string, unknown> }) => void) | null; postMessage: (m: unknown) => void }; process(i: Float32Array[][], o: Float32Array[][]): boolean };
let Processor: new () => Node;
beforeAll(async () => {
  Object.assign(globalThis, {
    sampleRate: SR, currentFrame: 0, currentTime: 0,
    AudioWorkletProcessor: class { port = { onmessage: null, postMessage: () => {} }; },
    registerProcessor: (_: string, c: new () => Node) => { Processor = c; },
  });
  await import('../src/audio/worklets/v2SinkProcessor.ts');
});
const run = <T,>(g: Generator<void, T, void>): T => { for (;;) { const s = g.next(); if (s.done) return s.value; } };

function rig() {
  const node = new Processor(), ring = new BackendMainSourceRing();
  const send = (data: Record<string, unknown>) => node.port.onmessage?.({ data });
  send({ type: 'backend-source-ring', buffer: ring.buffer });
  let frame = 0;
  return {
    send, enable: (c: V2Channel) => ring.enable(c, true),
    /** Spielt `frames` und liefert Main-Quelle(n) und Monitor. */
    play(frames: number, ...channels: V2Channel[]) {
      const main = Object.fromEntries(channels.map((c) => [c, new Float32Array(frames)])), monitor = new Float32Array(frames);
      for (let at = 0; at < frames; at += Q, frame += Q) {
        Object.assign(globalThis, { currentFrame: frame, currentTime: frame / SR });
        const out = [[new Float32Array(Q), new Float32Array(Q)]];
        node.process([], out);
        monitor.set(out[0][0], at);
        for (const c of channels) main[c].set(ring.read(c, SR)!.channels[0], at);
      }
      return { main, monitor };
    },
  };
}
const song = (seconds: number): Pcm => ({
  left: Float32Array.from({ length: seconds * SR }, (_, i) => 0.2 * Math.sin((2 * Math.PI * 220 * i) / SR) + ((i - 4800) % 24_000 < 40 && i >= 4800 ? 0.6 : 0)),
  right: null, sampleRate: SR,
});
const load = (r: ReturnType<typeof rig>, channel: string, id: string, pcm: Pcm) => {
  r.send({ type: 'sample-load', id, left: pcm.left.slice(), right: pcm.right?.slice() ?? null, sourceRate: pcm.sampleRate });
  r.send({ type: 'sample-assign', channel, id });
};

it('Teilung im laufenden Titel: vorher und nachher samplegleich das Lied, dazwischen der Drop – in Main und Monitor', () => {
  const title = song(10), patch = run(renderSplit({ title, grid: { bpm: 120, first: 0.1 }, start: 2.1, style: 'riser', buildBars: 1, dropBars: 1, root: 55, seed: 4 }));
  const a = rig(), b = rig();
  for (const r of [a, b]) { load(r, 'channel2', 't', title); r.enable('channel2'); r.send({ type: 'sample-trigger', channel: 'channel2' }); }
  const frames = Math.ceil((7.5 * SR) / Q) * Q, half = Math.ceil(SR / Q) * Q;
  const plain = a.play(frames, 'channel2');
  // Titel läuft schon eine Sekunde, dann kommt der Drop in Portionen (wie `V2LiveSink.patchSample`).
  const head = b.play(half, 'channel2');
  for (let i = 0; i < patch.left.length; i += 4096) b.send({ type: 'sample-patch', id: 't', at: patch.at + i, left: patch.left.slice(i, i + 4096), right: null });
  const tail = b.play(frames - half, 'channel2');
  const main = new Float32Array(frames), monitor = new Float32Array(frames);
  main.set(head.main.channel2); main.set(tail.main.channel2, half); monitor.set(head.monitor); monitor.set(tail.monitor, half);
  const end = patch.at + patch.left.length;
  expect(main.subarray(0, patch.at)).toEqual(plain.main.channel2.subarray(0, patch.at));
  expect(main.subarray(patch.at, end)).toEqual(patch.left);
  expect(main.subarray(end)).toEqual(plain.main.channel2.subarray(end));
  const diff = (from: number, to: number) => { let d = 0; for (let i = from; i < to; i++) d = Math.max(d, Math.abs(monitor[i] - plain.monitor[i])); return d; };
  expect(diff(0, patch.at - 1024)).toBe(0);
  expect(diff(patch.at, end)).toBeGreaterThan(0.1);
  // Portion für einen Titel, der nicht mehr geladen ist, oder über das Ende hinaus: wirkungslos.
  b.send({ type: 'sample-patch', id: 'weg', at: 0, left: new Float32Array(10), right: null });
  b.send({ type: 'sample-patch', id: 't', at: title.left.length - 5, left: new Float32Array(10), right: null });
});

it('Pad setzt samplegenau auf dem Schlag des laufenden Titels ein, die Schleife schließt taktgenau an', () => {
  const r = rig(), title = song(10);
  load(r, 'channel2', 't', title);
  const pad = run(renderPad({ sound: { name: 'x', category: 'custom', curves: [], bars: 1 }, bpm: 120, pitch: 0, level: 1, length: 1, loop: true, seed: 2, sampleRate: SR }));
  expect(pad.left.length).toBe(2 * SR);
  load(r, 'channel1', 'p', pad);
  r.enable('channel1');
  r.send({ type: 'sample-trigger', channel: 'channel2', offset: 0.5 });
  const lead = Math.ceil(SR / Q) * Q;
  r.play(lead);
  r.enable('channel1');
  r.send({ type: 'sample-trigger', channel: 'channel1', loop: true, alignTo: { channel: 'channel2', position: 2.1 } });
  const { main } = r.play(5 * SR - (5 * SR) % Q, 'channel1');
  // Titel lief ab 0,5 s; die Stelle 2,1 s liegt 1,6 s nach dem Start.
  const start = Math.round(1.6 * SR) - lead;
  expect(main.channel1.subarray(0, start).every((v) => v === 0)).toBe(true);
  expect(main.channel1.subarray(start, start + 2 * SR)).toEqual(pad.left);
  expect(main.channel1.subarray(start + 2 * SR, start + 3 * SR)).toEqual(pad.left.subarray(0, SR));
});
