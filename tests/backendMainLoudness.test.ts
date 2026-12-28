// masterMONK „Lautheit angleichen“ im maßgeblichen Pfad (Backend-Main) und im Monitor.
import { describe, expect, it } from 'vitest';
import { BackendMainProcessors, type MainProcessorSnapshot } from '../server/backendMainProcessors';
import { mainProcessorSnapshot } from '../server/backendMainProcessorControl';
import { BackendMasterGainNode } from '../src/core/audio/V2MonitorGraph';
import { MakeupRamp, masterMainParameters } from '../src/core/dsp/loudnessFollow';
import { createSessionRuntime } from '../server/sessionRuntime';

const SR = 48000, N = 480;
const tone = (start: number, amp: number) => {
  const pcm = new Float32Array(N * 2);
  for (let i = 0; i < N; i++) pcm[2 * i] = pcm[2 * i + 1] = amp * Math.sin(2 * Math.PI * 997 * (start + i) / SR);
  return pcm;
};
const master = (loudnessTarget?: number, extra: Record<string, unknown> = {}): MainProcessorSnapshot => ({
  master: { active: true, epoch: 'm', parameters: { limiter: { active: false }, ...extra, ...(loudnessTarget === undefined ? {} : { loudnessTarget }) } },
});
/** Rendert `seconds` und liefert den letzten Block plus größten Sprung des Gains. */
function run(p: BackendMainProcessors, snapshot: (block: number) => MainProcessorSnapshot, seconds: number, amp: number, from = 0) {
  let last = new Float32Array(0);
  const blocks = Math.round(seconds * SR / N);
  for (let b = 0; b < blocks; b++) last = Float32Array.from(p.process(new Map([['drop', tone((from + b) * N, amp)]]), snapshot(b)));
  return last;
}
const rmsDb = (pcm: Float32Array) => 10 * Math.log10(pcm.reduce((s, v) => s + v * v, 0) / pcm.length);

describe('Lautheit angleichen im Backend-Main', () => {
  it('aus (Vorgabe) ist bitgleich, auch mit gespeichertem Ziel', () => {
    const off = masterMainParameters({ backendMain: { limiter: { active: false } }, masterMe: { target_loudness: -8 } });
    expect(off).not.toHaveProperty('loudnessTarget');
    const a = new BackendMainProcessors(SR), b = new BackendMainProcessors(SR);
    const x = run(a, () => master(), 1, 0.2);
    const y = run(b, () => ({ master: { active: true, epoch: 'm', parameters: off } }), 1, 0.2);
    expect(Array.from(y)).toEqual(Array.from(x));
    expect(b.lastReport.makeupDb).toBe(0);
  });

  it('regelt den Main auf das Ziel: 997 Hz stereo bei −20 dBFS Spitze = −20 LUFS, Ziel −14 → +6 dB', () => {
    const p = new BackendMainProcessors(SR);
    const out = run(p, () => master(-14), 8, 0.1);
    expect(p.lastReport.makeupDb).toBeGreaterThan(5.8);
    expect(p.lastReport.makeupDb).toBeLessThan(6.2);
    expect(rmsDb(out)).toBeCloseTo(-17.01, 0);
  });

  it('höchstens 2 dB/s und ±12 dB; Ausschalten fährt ohne Sprung auf 0 dB zurück', () => {
    const p = new BackendMainProcessors(SR);
    run(p, () => master(-5), 1, 0.001);
    expect(p.lastReport.makeupDb).toBeLessThanOrEqual(2.001);
    run(p, () => master(-5), 9, 0.001);
    expect(p.lastReport.makeupDb).toBe(12);
    let before = 12;
    for (let b = 0; b < 700; b++) {
      run(p, () => master(), N / SR, 0.001, b);
      expect(before - p.lastReport.makeupDb).toBeLessThanOrEqual(2 * N / SR + 1e-6);
      before = p.lastReport.makeupDb;
    }
    expect(p.lastReport.makeupDb).toBe(0);
  });

  it('Stille hält den Gain', () => {
    const p = new BackendMainProcessors(SR);
    run(p, () => master(-14), 8, 0.1);
    // Während das 3-s-Fenster leerläuft, sinkt die Short-term-Lautheit noch; danach steht der Wert.
    run(p, () => master(-14), 10, 0);
    const held = p.lastReport.makeupDb;
    run(p, () => master(-14), 4, 0);
    expect(p.lastReport.makeupDb).toBe(held);
  });

  it('der Master-Fader wird nicht weggeregelt (Messung davor)', () => {
    const p = new BackendMainProcessors(SR), q = new BackendMainProcessors(SR);
    run(p, () => master(-14), 8, 0.1);
    run(q, () => master(-14, { gain: 0.25 }), 8, 0.1);
    expect(q.lastReport.makeupDb).toBe(p.lastReport.makeupDb);
  });

  it('ohne masterMONK-Halter wirkungslos', () => {
    const p = new BackendMainProcessors(SR);
    run(p, () => ({ master: { active: false, epoch: 'm', parameters: { loudnessTarget: -8 } } }), 2, 0.1);
    expect(p.lastReport.makeupDb).toBe(0);
  });

  it('der Server liest Schalter und Ziel aus den masterMONK-Einstellungen; nur der Halter schreibt', async () => {
    const runtime = createSessionRuntime();
    await runtime.acquirePluginLock('master', 'u');
    runtime.session.applyEvent({ id: crypto.randomUUID(), type: 'plugin-state', senderUserId: 'u', pluginId: 'master', state: 'PRO' });
    const write = (user: string, target: number) => runtime.session.setPluginSettings('master', user,
      { masterMe: { target_loudness: target, loudness_follow: 1 }, backendMain: { gain: 0.5 } }).ok;
    expect(write('u', -11)).toBe(true);
    expect(write('fremd', -6)).toBe(false);
    expect(mainProcessorSnapshot(runtime.session, runtime.delegations).master).toMatchObject({ active: true, parameters: { gain: 0.5, loudnessTarget: -11 } });
  });
});

describe('Monitor folgt dem gemeldeten Gain des Backend-Main', () => {
  const block = (node: BackendMasterGainNode) => {
    const input = [new Float32Array(N).fill(0.5), new Float32Array(N).fill(0.5)];
    (node as unknown as { inputBuffer: () => Float32Array[] }).inputBuffer = () => input;
    node.process({ sampleRate: SR, bufferSize: N } as never);
    return (node.outputs[0].buffer as Float32Array[])[0];
  };
  it('0 dB ist bitgleich, sonst dieselbe Rampe wie im Backend', () => {
    const node = new BackendMasterGainNode('n');
    expect(Array.from(block(node))).toEqual(Array(N).fill(0.5));
    node.setMakeupDb(6);
    const ramp = new MakeupRamp(SR); ramp.setTarget(6);
    const out = block(node);
    for (let i = 0; i < N; i++) expect(out[i]).toBe(Math.fround(0.5 * Math.fround(ramp.advance())));
  });
});
