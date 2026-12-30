import { describe, expect, it } from 'vitest';
import { BackendMainProcessors, type ProcessorSnapshot } from '../server/backendMainProcessors';
import { V2_CHANNELS } from '../src/core/audio/V2StudioGraph';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { backendMainMasterGain } from '../src/core/dsp/backendMainMasterGain';
import { monitorSourceDspState, monitorSpatialReturnState } from '../src/core/audio/monitorSendState';
import { mixerDeskParameters } from '../server/backendMainProcessorControl';
import { deskMasterLevel } from '../src/core/mixer/deskChannel';

// TODO 3.5: Lücken 3–5 zwischen Monitor- und Backend-Kette – Backend-Main ist die Wahrheit.
const SR = 48000;
const N = 128;
const BLOCKS = 120;
const sine = (hz: number, amp: number, phase = 0) => {
  const s = new Float32Array(N * BLOCKS);
  for (let i = 0; i < s.length; i++) s[i] = amp * Math.sin((2 * Math.PI * hz * i) / SR + phase);
  return s;
};

interface Run {
  left: Float32Array; right: Float32Array;
  monitor: (g: V2MonitorGraph, block: number) => void;
  backend: (block: number) => ProcessorSnapshot;
}
function renderBoth({ left, right, monitor, backend }: Run) {
  const g = new V2MonitorGraph(SR, N);
  const p = new BackendMainProcessors(SR);
  const total = left.length;
  const mon = [new Float32Array(total), new Float32Array(total)];
  const be = [new Float32Array(total), new Float32Array(total)];
  const silence = new Float32Array(N);
  for (let b = 0; b < total / N; b++) {
    monitor(g, b);
    g.setSourceBuffer('channel1', [left.slice(b * N, (b + 1) * N), right.slice(b * N, (b + 1) * N)]);
    for (const ch of V2_CHANNELS) if (ch !== 'channel1') g.setSourceBuffer(ch, [silence]);
    const r = g.renderMain({ sampleRate: SR, bufferSize: N, quantum: N / SR, currentTime: (b * N) / SR })!;
    mon[0].set(r[0], b * N); mon[1].set(r[1], b * N);
    const inter = new Float32Array(2 * N);
    for (let i = 0; i < N; i++) { inter[2 * i] = left[b * N + i]; inter[2 * i + 1] = right[b * N + i]; }
    const out = p.process(new Map([['drop', inter]]), backend(b), N);
    for (let i = 0; i < N; i++) { be[0][b * N + i] = out[2 * i]; be[1][b * N + i] = out[2 * i + 1]; }
  }
  return { mon, be };
}
const maxDiff = (a: Float32Array[], b: Float32Array[]) => {
  let m = 0;
  for (let ch = 0; ch < 2; ch++) for (let i = 0; i < a[ch].length; i++) m = Math.max(m, Math.abs(a[ch][i] - b[ch][i]));
  return m;
};
const peak = (x: Float32Array[]) => { let m = 0; for (const c of x) for (const v of c) m = Math.max(m, Math.abs(v)); return m; };

describe('TODO 3.5 Lücke 4: Master-Gain – eine Einstellung, eine Position (nach dem EQ, vor dem Limiter)', () => {
  it('Auswertung aus einer Quelle (gain vor masterVolumeDb, nur mit masterMONK aktiv)', () => {
    expect(backendMainMasterGain(false, { gain: 0.5 })).toBe(1);
    expect(backendMainMasterGain(true, { gain: 0.5, masterVolumeDb: -20 })).toBe(0.5);
    expect(backendMainMasterGain(true, { masterVolumeDb: -6 })).toBeCloseTo(Math.pow(10, -6 / 20), 12);
    expect(backendMainMasterGain(true, { gain: 9 })).toBe(2);
    expect(backendMainMasterGain(true, {})).toBe(1);
  });

  it('Monitor = Backend bitgleich inkl. Rampe bei Gain-Wechsel (Limiter Default an)', () => {
    const sig = sine(440, 0.4);
    const params = (b: number) => (b < 40 ? { gain: 0.5 } : b < 80 ? { masterVolumeDb: 4 } : { gain: 1.7 });
    const { mon, be } = renderBoth({
      left: sig, right: sig,
      monitor: (g, b) => g.setMasterLimiter(true, params(b)),
      backend: (b) => ({ master: { active: true, parameters: params(b), epoch: 1 } }),
    });
    expect(peak(be)).toBeGreaterThan(0.1);
    expect(maxDiff(mon, be)).toBe(0);
  });

  it('masterMONK OFF → Gain 1 in beiden Ketten (gespeicherter Gain wirkt nicht)', () => {
    const sig = sine(440, 0.3);
    const { mon, be } = renderBoth({
      left: sig, right: sig,
      monitor: (g) => g.setMasterLimiter(false, { gain: 0.2 }),
      backend: () => ({ master: { active: false, parameters: { gain: 0.2 }, epoch: 1 } }),
    });
    expect(maxDiff(mon, be)).toBe(0);
    expect(peak(be)).toBeGreaterThan(0.29);
  });
});

describe('TODO 3.5 Lücke 5: Spatial-Return im Monitor wie Backend-Main', () => {
  const mixer = (send: number) => ({ active: true, parameters: { sources: { drop: { sendSpatial: send } } }, epoch: 1 });
  it('Zustand aus der Session: Autorität, pan/width und sendSpatial je Quelle → Kanal', () => {
    const s = monitorSpatialReturnState({ state: 'PRO', owner: 'a', delegation: null,
      spatialSettings: { backendMain: { pan: 0.6, width: 1.5 } }, mixerSettings: { backendMain: { sources: { drop: { sendSpatial: 0.7 }, song: { sendSpatial: 3 }, desk2: { sendSpatial: 0.4 } } } } });
    expect(s).toEqual({ active: true, pan: 0.6, width: 1.5, // Leitungen 1–8 = Plugins, 9–16 = Titelkanäle des Pults.
      sourceSends: [0.7, 1, 0, 0, 0, 0, 0, 0, 0, 0.4, 0, 0, 0, 0, 0, 0] });
    expect(monitorSpatialReturnState({ state: 'OFF', owner: 'a', delegation: null, spatialSettings: {}, mixerSettings: {} }).active).toBe(false);
  });

  it('Parität Stereo-Matrix (pan/width/send, Ein-/Ausschalten mit 5-ms-Rampe) innerhalb 1e-6', () => {
    const left = sine(330, 0.4), right = sine(550, 0.25, 1);
    const on = (b: number) => b >= 10 && b < 90;
    const pan = (b: number) => (b < 50 ? 0.6 : -0.4);
    const { mon, be } = renderBoth({
      left, right,
      monitor: (g, b) => g.setSpatialReturn(on(b), { pan: pan(b), width: 1.5 }, [0.7, 0, 0, 0, 0, 0, 0, 0]),
      backend: (b) => ({ mixer: mixer(0.7), spatial: { active: on(b), parameters: { pan: pan(b), width: 1.5 }, epoch: 1 } }),
    });
    // Der Return verändert Main hörbar …
    const dry = renderBoth({ left, right, monitor: () => undefined, backend: () => ({ mixer: mixer(0.7) }) });
    expect(maxDiff(dry.be, be)).toBeGreaterThan(0.05);
    // … und der Monitor bildet ihn nach (Float32-Summe im Monitor vs. Float64 im Backend).
    expect(maxDiff(mon, be)).toBeLessThan(1e-6);
  });

  it('spatialMONK aus → Monitor-Summe bitgleich zum Zustand ohne Spatial-Return', () => {
    const sig = sine(440, 0.3);
    const { mon, be } = renderBoth({
      left: sig, right: sig,
      monitor: (g) => g.setSpatialReturn(false, { pan: 1, width: 0 }, [1, 1, 1, 1, 1, 1, 1, 1]),
      backend: () => ({ mixer: mixer(1), spatial: { active: false, parameters: { pan: 1, width: 0 }, epoch: 1 } }),
    });
    expect(maxDiff(mon, be)).toBe(0);
  });
});

describe('TODO 3.5 Lücke 3: Master-FX/Reverb nur über Makro 3', () => {
  it('Build-up-Ende (Master-FX Wet 0, Hall aus) ist bitgleich zum Backend-Bypass', () => {
    const sig = sine(440, 0.3);
    const { mon, be } = renderBoth({
      left: sig, right: sig,
      monitor: (g) => { g.setMasterReverb(false, 0, 0, 0, 1); g.setMasterFx(0, 0, 0, 0); },
      backend: () => ({}),
    });
    expect(maxDiff(mon, be)).toBe(0);
  });
});

describe('TODO 3.5 Lücken 1+2: dspMONK je Quelle, kein ModMatrix-/Dynamics-Insert auf der Summe', () => {
  it('dspMONK auf eine andere Quelle gezielt: Summe unverändert – Monitor (ohne Summen-DSP/ModMatrix/Dynamics) = Backend bitgleich', () => {
    const sig = sine(2500, 0.3);
    const dsp = { active: true, parameters: { cutoff: 400, resonance: 0.9, drive: 0.8, targets: ['song'] }, epoch: 1 };
    const { mon, be } = renderBoth({ left: sig, right: sig, monitor: () => undefined, backend: () => ({ dsp }) });
    expect(maxDiff(mon, be)).toBe(0);
    const g = new V2MonitorGraph(SR, N);
    expect(g.masterModMatrix.enabled.value).toBe(0);
    expect(g.masterDynamics.enabled.value).toBe(0);
  });
});

describe('TODO 3.5 (a): dspMONK je Quelle – Monitor hört dieselbe Kanal-DSP wie Backend-Main', () => {
  it('Session-Stand: Autorität wie Backend, Parameter aus dsp.backendMain, Epoche aus Halter/Delegation', () => {
    const s = monitorSourceDspState({ state: 'PRO', owner: 'a', delegation: null, dspSettings: { backendMain: { cutoff: 500, targets: ['drop'] } } });
    expect(s).toEqual({ active: true, params: { cutoff: 500, targets: ['drop'] }, epoch: 'a:' });
    expect(monitorSourceDspState({ state: 'OFF', owner: 'a', delegation: null, dspSettings: {} }).active).toBe(false);
    expect(monitorSourceDspState({ state: 'AUTO_AI', owner: null, delegation: { expiresAt: 2, generationId: 'g' }, dspSettings: {}, now: 1 }))
      .toEqual({ active: true, params: {}, epoch: ':g' });
  });

  it('dspMONK auf die Quelle gezielt (Ein/Aus mit Rampe, Parameterwechsel, Drive) – Monitor = Backend bitgleich', () => {
    const left = sine(220, 0.4), right = sine(3300, 0.3, 0.5);
    const on = (b: number) => b >= 10 && b < 90;
    const params = (b: number) => ({ cutoff: b < 50 ? 600 : 2400, resonance: 0.8, depth: 0.7, drive: 0.5, targets: ['drop'] });
    const { mon, be } = renderBoth({
      left, right,
      monitor: (g, b) => g.setSourceDsp(on(b), params(b), 'e1'),
      backend: (b) => ({ dsp: { active: on(b), parameters: params(b), epoch: 1 } }),
    });
    const dry = renderBoth({ left, right, monitor: () => undefined, backend: () => ({}) });
    expect(maxDiff(dry.be, be)).toBeGreaterThan(0.05);
    expect(maxDiff(mon, be)).toBe(0);
  });
});

describe('TODO 3.5 (b): Makro 1 – Monitor rechnet wie Backend-Main (SmoothedSwitchFilter)', () => {
  it('Tiefpass-/Hochpass-Sweep und Rückkehr in den Bypass innerhalb 1e-6 (Float32- vs. Float64-Summe)', () => {
    const left = sine(5000, 0.3), right = sine(80, 0.3, 1);
    const flt = (b: number) => (b < 10 ? 0 : b < 50 ? -0.7 : b < 80 ? 0.6 : 0);
    const { mon, be } = renderBoth({
      left, right,
      monitor: (g, b) => g.setMasterMacroFilter(flt(b)),
      backend: (b) => ({ mixer: { active: true, parameters: { masterFilter: flt(b) }, epoch: 1 } }),
    });
    const dry = renderBoth({ left, right, monitor: () => undefined, backend: () => ({}) });
    expect(maxDiff(dry.be, be)).toBeGreaterThan(0.05);
    expect(maxDiff(mon, be)).toBeLessThan(1e-6);
  });
});

describe('TODO 3.5 (c): Pult-Master-Fader ist Main-Pegel (Pioneer-DJM-Logik) – im Backend-Main wie im Monitor', () => {
  it('eine Einstellung: desk.master → masterLevel (geklemmt 0..1,5, fehlt → 1)', () => {
    expect(mixerDeskParameters({ channels: [], master: 0.5 })?.masterLevel).toBe(0.5);
    expect(mixerDeskParameters({ channels: [], master: 9 })?.masterLevel).toBe(1.5);
    expect(mixerDeskParameters({ channels: [] })?.masterLevel).toBe(1);
    expect(deskMasterLevel(Number.NaN)).toBe(1);
  });

  it('gleiche Stufe und 5-ms-Rampe wie der masterMONK-Gain – Monitor = Backend bitgleich', () => {
    const sig = sine(440, 0.4);
    const level = (b: number) => (b < 40 ? 0.8 : b < 80 ? 0.3 : 1.2);
    const { mon, be } = renderBoth({
      left: sig, right: sig,
      monitor: (g, b) => { g.setDeskMasterLevel(level(b)); g.setMasterLimiter(true, { gain: 0.9 }); },
      backend: (b) => ({ mixer: { active: true, parameters: { masterLevel: level(b) }, epoch: 1 }, master: { active: true, parameters: { gain: 0.9 }, epoch: 1 } }),
    });
    expect(peak(be.map((c) => c.subarray(60 * N, 75 * N)))).toBeLessThan(0.4 * 0.3 * 0.9 + 1e-6);
    expect(maxDiff(mon, be)).toBe(0);
  });
});
