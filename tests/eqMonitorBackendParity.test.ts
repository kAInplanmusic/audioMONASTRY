/**
 * TODO 2.4 A5: Main-Anteil im Monitor (`V2MonitorGraph.masterEq`, 48 kHz) und
 * Backend-Main-EQ (`BackendMainProcessors`, 96 kHz) haben denselben
 * Betragsfrequenzgang wie die analytische SSOT-Kette (`shared/eqMath.ts`) bei
 * der jeweiligen Rate: jedes der 12 Bänder einzeln ±12 dB, ein Preset, Vorpegel.
 * Toleranz ≤ 0,1 dB (docs/DSP_PARITY_TOLERANCES.md, Abschnitt 1).
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS } from '../shared/eqBands';
import { chainMagnitude } from '../shared/eqMath';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { AudioPort } from '../src/core/audio/AudioGraph';
import { BackendMainProcessors } from '../server/backendMainProcessors';

const MONITOR_SR = 48000;
const BACKEND_SR = 96000;
const TOL_DB = 0.1;
const AMP = 0.02; // weit unter jeder Limiter-/Dynamik-Schwelle des Backend-Mains
const BLOCK = 128;
const BACKEND_PACKET = BACKEND_SR / 100;

function sine(freq: number, sr: number, frames: number): Float32Array {
  return Float32Array.from({ length: frames }, (_, i) => AMP * Math.sin((2 * Math.PI * freq * i) / sr));
}

function tailDb(x: ArrayLike<number>, y: ArrayLike<number>, from: number, to: number, stride = 1, offset = 0): number {
  let ex = 0;
  let ey = 0;
  for (let i = from; i < to; i++) {
    const a = x[i];
    const b = y[i * stride + offset];
    ex += a * a;
    ey += b * b;
  }
  return 10 * Math.log10(ey / ex);
}

function monitorDb(gains: number[], preampDb: number, freq: number): number {
  const graph = new V2MonitorGraph(MONITOR_SR, BLOCK);
  expect(graph.setMasterEqBands(gains, preampDb)).toBe(true);
  const node = graph.masterEq;
  const frames = MONITOR_SR; // 1 s, Auswertung über die letzten 0,5 s
  const x = sine(freq, MONITOR_SR, frames);
  const y = new Float32Array(frames);
  const port = new AudioPort(node, 'output', 'parity-input');
  node.inputs[0].connections[0] = port;
  for (let start = 0; start < frames; start += BLOCK) {
    const inL = x.slice(start, start + BLOCK);
    port.buffer = [inL, inL.slice()];
    node.process({ sampleRate: MONITOR_SR, bufferSize: BLOCK, currentTime: start / MONITOR_SR, quantum: BLOCK });
    y.set((node.outputs[0].buffer as Float32Array[])[0], start);
  }
  return tailDb(x, y, frames / 2, frames);
}

function backendDb(gains: number[], preampDb: number, freq: number): number {
  const proc = new BackendMainProcessors(BACKEND_SR);
  const frames = BACKEND_SR;
  const x = sine(freq, BACKEND_SR, frames);
  const interleaved = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) { interleaved[2 * i] = x[i]; interleaved[2 * i + 1] = x[i]; }
  const out = new Float32Array(frames * 2);
  const snapshot = { eq: { active: true, parameters: { main: { bands: gains, preampDb } }, epoch: 1 } };
  // 10-ms-Pakete wie im Backend-Main (R10); der Vorpegel rampt je Block.
  for (let start = 0; start < frames; start += BACKEND_PACKET) {
    const chunk = interleaved.slice(2 * start, 2 * (start + BACKEND_PACKET));
    out.set(proc.process(new Map([['song', chunk]]), snapshot), 2 * start);
  }
  return tailDb(x, out, frames / 2, frames, 2, 0);
}

function expectedDb(gains: number[], preampDb: number, freq: number, sr: number): number {
  const bands = EQ_BANDS.map((d, i) => ({ type: d.type, freq: d.freq, q: d.q, gainDb: gains[i], matched: true }));
  return preampDb + 20 * Math.log10(chainMagnitude(bands, freq, sr));
}

function checkBoth(gains: number[], preampDb: number, freq: number): void {
  const mon = monitorDb(gains, preampDb, freq);
  const be = backendDb(gains, preampDb, freq);
  expect(Math.abs(mon - expectedDb(gains, preampDb, freq, MONITOR_SR))).toBeLessThanOrEqual(TOL_DB);
  expect(Math.abs(be - expectedDb(gains, preampDb, freq, BACKEND_SR))).toBeLessThanOrEqual(TOL_DB);
}

describe('A5: Monitor-Main-EQ (48 kHz) = Backend-Main-EQ (96 kHz) = eqMath', () => {
  for (let b = 0; b < EQ_BANDS.length; b++) {
    for (const gain of [12, -12]) {
      it(`Band ${b} (${EQ_BANDS[b].freq} Hz, ${EQ_BANDS[b].type}) bei ${gain > 0 ? '+' : ''}${gain} dB`, () => {
        const gains = EQ_BANDS.map((_d, i) => (i === b ? gain : 0));
        checkBoth(gains, 0, Math.min(EQ_BANDS[b].freq, 18000));
      });
    }
  }

  it('Preset (gemischte Gains) an mehreren Punkten', () => {
    const preset = [4, 2, -3, 0, 1.5, -2, 3, 0, -4, 2.5, 5, -1];
    for (const f of [40, 150, 700, 2500, 9000, 16000]) checkBoth(preset, 0, f);
  });

  it('Vorpegel −6 dB mit Boost', () => {
    const gains = EQ_BANDS.map((_d, i) => (i === 6 ? 9 : 0));
    for (const f of [100, EQ_BANDS[6].freq, 12000]) checkBoth(gains, -6, f);
  });
});
