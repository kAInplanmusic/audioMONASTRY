// @vitest-environment node
/**
 * syntisamplerMONK im echten V2-Prozessor: der Klang liegt auf dem Quellkanal
 * des Plugins (channel4), Muster folgen der Transport-Uhr, ein Titel auf dem
 * Bus und Mute gewinnen, instruMONK (channel5) bleibt unberührt.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { sanitizePatch } from '../src/core/instrument/synti/patch';
import { createSyntiTables } from '../src/core/instrument/synti/tables';
import type { SyntiMessage, SyntiPattern } from '../src/core/instrument/synti/syntiBank';
import { BackendMainSourceRing } from '../src/core/audio/backendMainSourceTap';
import { bankWith, rms } from './syntiHelpers';

const SR = 48000, Q = 128;
interface Proc { port: { onmessage: ((e: { data: unknown }) => void) | null; postMessage: (m: Record<string, unknown>) => void }; process(i: Float32Array[][], o: Float32Array[][]): boolean }
let Ctor: new () => Proc;
beforeAll(async () => {
  Object.assign(globalThis, {
    sampleRate: SR, currentFrame: 0, currentTime: 0,
    AudioWorkletProcessor: class { port = { onmessage: null, postMessage: () => {} }; },
    registerProcessor: (_n: string, c: new () => Proc) => { Ctor = c; },
  });
  await import('../src/audio/worklets/v2SinkProcessor.ts');
});

const SINE = sanitizePatch({ layers: [{ source: 'va', shape: 0, filter: 0, vel: 0, aA: 0.001, aS: 1, aR: 0.02 }], reverb: 0, chorus: 0, delay: 0 });
function create(pattern: SyntiPattern | null = null) {
  const p = new Ctor(), messages: Record<string, unknown>[] = [];
  let frame = 0;
  p.port.postMessage = (m) => { messages.push({ ...m }); };
  const send = (data: unknown) => p.port.onmessage?.({ data });
  const synti = (m: SyntiMessage) => send({ type: 'synti', synti: m });
  const run = (seconds: number): Float32Array => {
    const blocks = Math.ceil((seconds * SR) / Q), out = new Float32Array(blocks * Q);
    for (let b = 0; b < blocks; b++) {
      Object.assign(globalThis, { currentFrame: frame, currentTime: frame / SR });
      const o = [new Float32Array(Q), new Float32Array(Q)];
      p.process([], [o]);
      out.set(o[0], b * Q);
      frame += Q;
    }
    return out;
  };
  synti({ kind: 'tables', data: createSyntiTables() });
  synti({ kind: 'patch', patch: SINE, fm: [null] });
  if (pattern) synti({ kind: 'pattern', pattern });
  return { send, synti, run, messages };
}
const everyFourth: SyntiPattern = { notes: Array.from({ length: 16 }, (_, i) => (i % 4 === 0 ? 69 : 0)), gate: 0.5, tracks: [] };
const transport = (playing: boolean) => ({ type: 'transport', playing, bpm: 120, swing: 0, gate: 0.9, stepCount: 16 });

describe('syntisamplerMONK im V2-Worklet', () => {
  it('Note klingt am Ausgang und endet nach dem Loslassen vollständig', () => {
    const w = create();
    expect(rms(w.run(0.1))).toBe(0);
    w.synti({ kind: 'note', on: true, note: 69, velocity: 0.8 });
    expect(rms(w.run(0.2))).toBeGreaterThan(0.01);
    w.synti({ kind: 'note', on: false, note: 69 });
    w.run(1.5);
    expect(rms(w.run(0.2))).toBeLessThan(1e-6);
  });

  it('Muster folgt dem Transport und meldet jeden Schritt; Stopp hält es an', () => {
    const w = create(everyFourth);
    expect(rms(w.run(0.6))).toBe(0);
    w.send(transport(true));
    expect(rms(w.run(1.1))).toBeGreaterThan(0.01);
    const steps = w.messages.filter((m) => m.type === 'synti-step').map((m) => m.absStep as number);
    expect(steps.length).toBeGreaterThanOrEqual(8);
    expect(steps).toEqual(steps.map((_, i) => steps[0] + i));
    w.send(transport(false));
    w.run(1.5);
    expect(rms(w.run(0.6))).toBeLessThan(1e-6);
  });

  it('Beitragender ohne eigenen Transport: das Muster läuft an der geteilten Uhr, um den Vorlauf früher', () => {
    const w = create(everyFourth);
    // Hörbar ist Schritt 0; die Quelle steht 2,5 Schritte weiter vorn.
    w.send({ type: 'follow-transport', playing: true, bpm: 120, stepCount: 16, followPosition: 0, sourcePosition: 2.5, followFrame: 0, transportEpoch: 1 });
    const x = w.run(0.4);
    const steps = w.messages.filter((m) => m.type === 'synti-step').map((m) => m.absStep);
    expect(steps.slice(0, 2)).toEqual([3, 4]);
    // Schritt 4 (Note) liegt 1,5 Schritte = 9000 Samples nach dem Anker.
    const first = x.findIndex((v) => Math.abs(v) > 1e-4);
    expect(first).toBeGreaterThanOrEqual(9000);
    expect(first).toBeLessThan(9000 + 600);
    w.send({ type: 'follow-transport', playing: false, bpm: 120, stepCount: 16, followPosition: 0, followFrame: 0, transportEpoch: 1 });
    w.run(1.5);
    expect(rms(w.run(0.6))).toBeLessThan(1e-6);
  });

  it('ein Titel auf dem Bus und Mute gewinnen', () => {
    const w = create();
    w.synti({ kind: 'note', on: true, note: 69, velocity: 0.8 });
    w.run(0.2);
    w.send({ type: 'title-channels', titleChannels: ['channel4'] });
    w.run(0.3);
    expect(rms(w.run(0.2))).toBeLessThan(1e-6);
    w.send({ type: 'title-channels', titleChannels: [] });
    w.run(0.1);
    expect(rms(w.run(0.2))).toBeGreaterThan(0.01);
    w.send({ type: 'mute', channel: 'channel4', muted: true });
    w.run(0.5);
    expect(rms(w.run(0.2))).toBeLessThan(1e-4);
  });

  it('Backend-Main bekommt auf channel4 genau die Samples des Klangerzeugers, channel5 (instruMONK) bleibt leer', () => {
    const w = create(), ring = new BackendMainSourceRing();
    ring.enable('channel4', true); ring.enable('channel5', true);
    w.send({ type: 'backend-source-ring', buffer: ring.buffer });
    w.synti({ kind: 'note', on: true, note: 69, velocity: 0.8 });
    const own = bankWith(SINE);
    own.handle({ kind: 'note', on: true, note: 69, velocity: 0.8 });
    const heard = rms(w.run(0.05));
    const tap = ring.read('channel4', SR)!, other = ring.read('channel5', SR)!;
    let error = 0;
    for (let b = 0; b * Q + Q <= tap.frameCount; b++) {
      own.render(Q);
      for (let i = 0; i < Q; i++) error = Math.max(error, Math.abs(own.left[i] - tap.channels[0][b * Q + i]), Math.abs(own.right[i] - tap.channels[1][b * Q + i]));
    }
    expect(tap.frameCount).toBeGreaterThan(2000);
    expect(rms(tap.channels[0])).toBeGreaterThan(0.01);
    expect(heard).toBeGreaterThan(0.01);
    expect(error).toBe(0);
    expect(rms(other.channels[0])).toBe(0);
  });

  it('kill leert auch Hall und Echo', () => {
    const w = create();
    w.synti({ kind: 'patch', patch: { ...SINE, reverb: 1, reverbSize: 1, delay: 1, delayFb: 0.8 }, fm: [null] });
    w.synti({ kind: 'note', on: true, note: 69, velocity: 0.8, gate: 0.1 });
    w.run(0.4);
    expect(rms(w.run(0.2))).toBeGreaterThan(1e-4);
    w.synti({ kind: 'stop', kill: true });
    w.run(0.2);
    expect(rms(w.run(0.2))).toBeLessThan(1e-6);
  });
});
