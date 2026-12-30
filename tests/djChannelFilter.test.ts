import { describe, expect, it } from 'vitest';
import {
  DJ_FILTER_DEADZONE,
  DJ_FILTER_HP_MAX_HZ,
  DJ_FILTER_HP_MIN_HZ,
  DJ_FILTER_LP_MAX_HZ,
  DJ_FILTER_LP_MIN_HZ,
  createBiquadCoefficients,
  djFilterCoefficients,
  djFilterSetting,
} from '../src/core/dsp/djChannelFilter';
import { DjChannelFilterNode } from '../src/core/audio/nodes/djChannelFilterNode';
import { V2_CHANNELS, V2StudioGraph } from '../src/core/audio/V2StudioGraph';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import type { IProcessingContext } from '../src/core/audio/types';

const SR = 48000;
const N = 128;
const ctx = (block: number): IProcessingContext => ({ sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: (block * N) / SR });

function sine(freq: number, block: number): Float32Array {
  const b = new Float32Array(N);
  for (let i = 0; i < N; i++) b[i] = Math.sin((2 * Math.PI * freq * (block * N + i)) / SR) * 0.5;
  return b;
}
function rms(b: Float32Array): number {
  let s = 0;
  for (const v of b) s += v * v;
  return Math.sqrt(s / b.length);
}
/** Treibt einen Node mit Sinus und liefert RMS-Verhältnis Aus/Ein im eingeschwungenen Zustand. */
function gainAt(node: DjChannelFilterNode, freq: number): number {
  const port = { buffer: null as Float32Array[] | null };
  (node.inputs[0] as unknown as { connections: unknown[] }).connections = [port];
  let inR = 0; let outR = 0;
  for (let k = 0; k < 200; k++) {
    const x = sine(freq, k);
    port.buffer = [x, x];
    node.process(ctx(k));
    if (k >= 100) { inR += rms(x); outR += rms(node.outputs[0].buffer![0]); }
  }
  return outR / inR;
}

describe('DJ-Kanalfilter: Reglerkurve', () => {
  it('Mitte und Totzone = Bypass, nicht endlich = Mitte', () => {
    expect(djFilterSetting(0).kind).toBe('bypass');
    expect(djFilterSetting(DJ_FILTER_DEADZONE).kind).toBe('bypass');
    expect(djFilterSetting(-DJ_FILTER_DEADZONE).kind).toBe('bypass');
    expect(djFilterSetting(Number.NaN).kind).toBe('bypass');
  });
  it('links Tiefpass, rechts Hochpass, Anschläge auf den Grenzfrequenzen', () => {
    expect(djFilterSetting(-1)).toEqual({ kind: 'lowpass', frequency: expect.closeTo(DJ_FILTER_LP_MIN_HZ, 6) });
    expect(djFilterSetting(1)).toEqual({ kind: 'highpass', frequency: expect.closeTo(DJ_FILTER_HP_MAX_HZ, 6) });
    expect(djFilterSetting(-5).frequency).toBeCloseTo(DJ_FILTER_LP_MIN_HZ, 6);
    expect(djFilterSetting(-0.0201).frequency / DJ_FILTER_LP_MAX_HZ).toBeGreaterThan(0.99);
    expect(djFilterSetting(0.0201).frequency / DJ_FILTER_HP_MIN_HZ).toBeLessThan(1.01);
  });
  it('monoton: weiter links = tiefer, weiter rechts = höher', () => {
    expect(djFilterSetting(-0.8).frequency).toBeLessThan(djFilterSetting(-0.3).frequency);
    expect(djFilterSetting(0.8).frequency).toBeGreaterThan(djFilterSetting(0.3).frequency);
  });
  it('Koeffizienten: Bypass = Identität, LP-DC-Gain 1, HP-DC-Gain 0', () => {
    const c = createBiquadCoefficients();
    expect(djFilterCoefficients('bypass', 0, SR, c)).toEqual({ b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 });
    djFilterCoefficients('lowpass', 1000, SR, c);
    expect((c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2)).toBeCloseTo(1, 9);
    djFilterCoefficients('highpass', 1000, SR, c);
    expect((c.b0 + c.b1 + c.b2) / (1 + c.a1 + c.a2)).toBeCloseTo(0, 9);
    // Über Nyquist geklemmt → stabil (|a2| < 1)
    djFilterCoefficients('lowpass', 1e6, 44100, c);
    expect(Math.abs(c.a2)).toBeLessThan(1);
  });
});

describe('DJ-Kanalfilter-Node', () => {
  it('Mitte reicht den Eingangspuffer unverändert durch (bitgleich, keine Latenz)', () => {
    const node = new DjChannelFilterNode('f');
    const x = sine(1000, 0);
    const port = { buffer: [x, x] as Float32Array[] | null };
    (node.inputs[0] as unknown as { connections: unknown[] }).connections = [port];
    node.process(ctx(0));
    expect(node.outputs[0].buffer).toBe(port.buffer);
    expect(node.isBypassed()).toBe(true);
  });
  it('Tiefpass dämpft Höhen, Hochpass dämpft Bässe, Durchlassbereich ≈ 0 dB', () => {
    const lp = new DjChannelFilterNode('lp'); lp.setValue(-0.6);
    expect(gainAt(lp, 8000)).toBeLessThan(0.1);
    const lp2 = new DjChannelFilterNode('lp2'); lp2.setValue(-0.6);
    expect(gainAt(lp2, 50)).toBeGreaterThan(0.95);
    const hp = new DjChannelFilterNode('hp'); hp.setValue(0.6);
    expect(gainAt(hp, 50)).toBeLessThan(0.1);
    const hp2 = new DjChannelFilterNode('hp2'); hp2.setValue(0.6);
    expect(gainAt(hp2, 15000)).toBeGreaterThan(0.95);
  });
  it('keine Allokation im Render-Pfad: Ausgangspuffer bleibt dasselbe Objekt', () => {
    const node = new DjChannelFilterNode('f'); node.setValue(0.5);
    const port = { buffer: null as Float32Array[] | null };
    (node.inputs[0] as unknown as { connections: unknown[] }).connections = [port];
    port.buffer = [sine(100, 0), sine(100, 0)];
    node.process(ctx(0));
    const first = node.outputs[0].buffer;
    port.buffer = [sine(100, 1), sine(100, 1)];
    node.setValue(0.7);
    node.process(ctx(1));
    expect(node.outputs[0].buffer).toBe(first);
  });
  it('zurück in die Mitte → wieder bitgleicher Bypass', () => {
    const node = new DjChannelFilterNode('f');
    node.setValue(-0.5); node.setValue(0);
    const x = sine(3000, 0);
    const port = { buffer: [x] as Float32Array[] | null };
    (node.inputs[0] as unknown as { connections: unknown[] }).connections = [port];
    node.process(ctx(0));
    expect(node.outputs[0].buffer).toBe(port.buffer);
  });
});

describe('DJ-Kanalfilter im V2-Kanalzug', () => {
  function energy(render: (k: number) => Float32Array[] | null, setSrc: (k: number) => void): number {
    let e = 0;
    for (let k = 0; k < 120; k++) {
      setSrc(k);
      const out = render(k);
      if (k >= 60 && out) e += rms(out[0]);
    }
    return e;
  }
  it('V2StudioGraph: Hochpass am Kanal dämpft einen 60-Hz-Ton im Master, Mitte nicht', () => {
    const g = new V2StudioGraph(SR, N);
    const setSrc = (k: number) => { const x = sine(60, k); g.setSourceBuffer('channel1', [x, x]); };
    const flat = energy((k) => g.render(ctx(k)), setSrc);
    g.setFilter('channel1', 0.8);
    const hp = energy((k) => g.render(ctx(k)), setSrc);
    expect(flat).toBeGreaterThan(0);
    expect(hp / flat).toBeLessThan(0.1);
    expect(g.filters.size).toBe(V2_CHANNELS.length);
  });
  it('V2MonitorGraph: Tiefpass wirkt auf MAIN, Mitte lässt MAIN unverändert', () => {
    const g = new V2MonitorGraph(SR, N);
    const setSrc = (k: number) => { const x = sine(10000, k); g.setSourceBuffer('channel2', [x, x]); };
    const flat = energy((k) => g.renderMain(ctx(k)), setSrc);
    g.setFilter('channel2', -0.7);
    const lp = energy((k) => g.renderMain(ctx(200 + k)), setSrc);
    expect(flat).toBeGreaterThan(0);
    expect(lp / flat).toBeLessThan(0.1);
    expect(g.filters.get('channel2')?.getKind()).toBe('lowpass');
  });
});
