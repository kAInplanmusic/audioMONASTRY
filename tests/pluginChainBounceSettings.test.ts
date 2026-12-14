import { describe, expect, it } from 'vitest';
import { bounceThroughPluginChain } from '../src/audio/pluginChainBounce';
import { masterBounceSnapshot, sessionBounceSnapshots } from '../src/plugins/bounceSettings';

const SR = 48000;
function loudSine(frames = SR / 2): Float32Array[] {
  const ch = new Float32Array(frames);
  for (let i = 0; i < frames; i++) ch[i] = 0.98 * Math.sin((2 * Math.PI * 220 * i) / SR);
  return [ch, Float32Array.from(ch)];
}
const peak = (chs: Float32Array[]) => chs.reduce((m, c) => c.reduce((a, v) => Math.max(a, Math.abs(v)), m), 0);
const bounce = (snapshots: ReturnType<typeof sessionBounceSnapshots>) =>
  bounceThroughPluginChain(loudSine(), { sampleRate: SR, yieldEveryBlocks: 0, snapshots });

describe('Bounce mit Session-Plugin-Settings', () => {
  it('Ceiling −6 dB: Export überschreitet −6 dBFS nie', async () => {
    const snaps = sessionBounceSnapshots((id) => (id === 'master' ? { masterMe: { limiter_threshold: -6, strength: 100 } } : null));
    expect(snaps[0]?.parameters).toMatchObject({ limiter_threshold: -6, strength: 100 });
    const out = await bounce(snaps);
    expect(peak(out.output)).toBeLessThanOrEqual(10 ** (-6 / 20) + 1e-6);
  });

  it('target_loudness wird an den Bounce-Adapter übergeben', () => {
    const snap = masterBounceSnapshot({ masterMe: { limiter_threshold: -1, strength: 100, target_loudness: -14 } });
    expect(snap?.parameters).toMatchObject({ target_loudness: -14, loudness_follow: 0 });
    const on = masterBounceSnapshot({ masterMe: { target_loudness: -14, loudness_follow: 1 } });
    expect(on?.parameters).toMatchObject({ target_loudness: -14, loudness_follow: 1 });
  });

  it('strength verändert den Export', async () => {
    const soft = await bounce([masterBounceSnapshot({ masterMe: { limiter_threshold: -6, strength: 20 } })!]);
    const hard = await bounce([masterBounceSnapshot({ masterMe: { limiter_threshold: -6, strength: 100 } })!]);
    let diff = 0;
    for (let i = 0; i < soft.output[0].length; i++) diff = Math.max(diff, Math.abs(soft.output[0][i] - hard.output[0][i]));
    expect(diff).toBeGreaterThan(1e-3);
  });

  it('ohne Settings: keine Snapshots, Export = Vorgaben', async () => {
    const snaps = sessionBounceSnapshots(() => null);
    expect(snaps).toEqual([]);
    const a = await bounce(snaps);
    const b = await bounceThroughPluginChain(loudSine(), { sampleRate: SR, yieldEveryBlocks: 0 });
    expect(a.output).toEqual(b.output);
  });

  it('Session-Modus: Aus = kein Limiter, An/KI = PRO mit gespeicherten Werten', async () => {
    const read = (id: string) => (id === 'master' ? { masterMe: { limiter_threshold: -6, strength: 100 } } : null);
    const off = sessionBounceSnapshots(read, { master: 'OFF' });
    expect(off[0]?.state).toBe('OFF');
    const outOff = await bounce(off);
    const plain = await bounceThroughPluginChain(loudSine(), { sampleRate: SR, yieldEveryBlocks: 0 });
    expect(outOff.output).toEqual(plain.output);
    for (const mode of ['PRO', 'AUTO_AI']) {
      const snaps = sessionBounceSnapshots(read, { master: mode });
      expect(snaps[0]).toMatchObject({ state: 'PRO', parameters: { limiter_threshold: -6, strength: 100 } });
      expect(peak((await bounce(snaps)).output)).toBeLessThanOrEqual(10 ** (-6 / 20) + 1e-6);
    }
  });
});
