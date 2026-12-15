/**
 * TODO 2.4 A6: EqPluginAdapter (Offline-Bounce) rechnet dieselbe 12-Band-SSOT-
 * Kette wie das eqProcessor-Worklet (shared/eqMath). Toleranz: gemessener
 * Betragsfrequenzgang vs. chainMagnitude ≤ 0,1 dB (docs/DSP_PARITY_TOLERANCES.md,
 * Abschnitt 1: Biquad-Kette, eingeschwungen, Float32-Puffer).
 */
import { describe, expect, it } from 'vitest';
import { EQ_BANDS } from '../shared/eqBands';
import { chainMagnitude } from '../shared/eqMath';
import { EqPluginAdapter, EQ_GAIN_PARAMS } from '../src/plugins/adapters/EqPluginAdapter';
import { bounceThroughPluginChain } from '../src/audio/pluginChainBounce';
import { eqBounceSnapshot, sessionBounceSnapshots } from '../src/plugins/bounceSettings';
import type { PluginState } from '../src/plugins/types';

const SR = 48000;
const TOL_DB = 0.1;

function measureDb(bandIndex: number, gainDb: number, freq: number): number {
  const adapter = new EqPluginAdapter();
  adapter.restore({ pluginId: 'eq', state: 'PRO' as PluginState, parameters: { [EQ_GAIN_PARAMS[bandIndex]]: gainDb } });
  const frames = SR; // 1 s, Auswertung über die letzten 0,5 s
  const x = Float32Array.from({ length: frames }, (_, i) => 0.25 * Math.sin((2 * Math.PI * freq * i) / SR));
  const y = x.slice();
  adapter.process({ channels: [y], sampleRate: SR, timestamp: 0, frameCount: frames });
  let ex = 0;
  let ey = 0;
  for (let i = frames / 2; i < frames; i++) { ex += x[i] * x[i]; ey += y[i] * y[i]; }
  return 10 * Math.log10(ey / ex);
}

describe('EqPluginAdapter = SSOT-12-Band-Kette (eqMath)', () => {
  for (let b = 0; b < EQ_BANDS.length; b++) {
    for (const gain of [12, -12]) {
      it(`Band ${b} (${EQ_BANDS[b].freq} Hz, ${EQ_BANDS[b].type}) bei ${gain > 0 ? '+' : ''}${gain} dB`, () => {
        const band = EQ_BANDS[b];
        const probe = Math.min(band.freq, 18000);
        const expected = 20 * Math.log10(chainMagnitude(
          EQ_BANDS.map((d, i) => ({ type: d.type, freq: d.freq, q: d.q, gainDb: i === b ? gain : 0, matched: true })),
          probe,
          SR,
        ));
        const measured = measureDb(b, gain, probe);
        expect(Math.abs(measured - expected)).toBeLessThanOrEqual(TOL_DB);
        expect(Math.abs(expected)).toBeGreaterThan(1); // Band wirkt wirklich
      });
    }
  }
});

function music(frames = SR / 2): Float32Array[] {
  const ch = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    ch[i] = 0.2 * Math.sin((2 * Math.PI * 60 * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 1000 * i) / SR)
      + 0.1 * Math.sin((2 * Math.PI * 9000 * i) / SR);
  }
  return [ch, Float32Array.from(ch)];
}
const bounce = (snapshots: ReturnType<typeof sessionBounceSnapshots>) =>
  bounceThroughPluginChain(music(), { sampleRate: SR, yieldEveryBlocks: 0, snapshots });

describe('Bounce mit eqMONK-Session-Settings', () => {
  const saved = { gains: [6, 0, 0, 0, 0, -6, 0, 0, 4, 0, 0, 0], qs: EQ_BANDS.map((b) => b.q), power: true };
  const read = (id: string) => (id === 'eq' ? saved : null);

  it('Snapshot trägt 12 Gains, 12 Q und power', () => {
    const snap = eqBounceSnapshot(saved)!;
    expect(snap.pluginId).toBe('eq');
    expect(snap.parameters).toMatchObject({ gain0: 6, gain5: -6, gain8: 4, q0: EQ_BANDS[0].q, power: true });
  });

  it('EQ-Settings verändern den Export gegenüber flach', async () => {
    const plain = await bounceThroughPluginChain(music(), { sampleRate: SR, yieldEveryBlocks: 0 });
    const eq = await bounce(sessionBounceSnapshots(read));
    let diff = 0;
    for (let i = 0; i < plain.output[0].length; i++) diff = Math.max(diff, Math.abs(plain.output[0][i] - eq.output[0][i]));
    expect(diff).toBeGreaterThan(1e-3);
  });

  it('Session-Modus Aus bzw. power=false = bit-identisch zum Export ohne EQ', async () => {
    const plain = await bounceThroughPluginChain(music(), { sampleRate: SR, yieldEveryBlocks: 0 });
    const off = sessionBounceSnapshots(read, { eq: 'OFF' });
    expect(off.find((s) => s.pluginId === 'eq')?.state).toBe('OFF');
    expect((await bounce(off)).output).toEqual(plain.output);
    const powerOff = sessionBounceSnapshots((id) => (id === 'eq' ? { ...saved, power: false } : null));
    expect((await bounce(powerOff)).output).toEqual(plain.output);
  });

  it('An und KI ergeben PRO', () => {
    for (const mode of ['PRO', 'AUTO_AI']) {
      expect(sessionBounceSnapshots(read, { eq: mode }).find((s) => s.pluginId === 'eq')?.state).toBe('PRO');
    }
  });
});
