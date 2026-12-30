// @vitest-environment node
/**
 * Phase 2: Funktionaler Test des echten v2SinkProcessor-Worklets.
 * ------------------------------------------------------------------
 * Stubt AudioWorklet-Globals (sampleRate/currentFrame/currentTime,
 * AudioWorkletProcessor, registerProcessor) und führt den echten Processor
 * deterministisch aus:
 *   * V2SampleClock-Step-Events werden sample-genau an den Main-Thread gemeldet
 *   * Aktive Patterns erzeugen im selben Render-Quantum einen hörbaren Burst
 *     (Start exakt am Step-Sample, nicht Block-gerundet)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { v2MasteringLookaheadSamples } from '../src/core/audio/live/v2Pdc';
import { V2SampleClock, type V2ScheduledStep } from '../src/core/audio/live/V2SampleClock';
import { CONTROL_OP, ControlRing } from '../src/core/audio/live/controlRing';
import { METER_LAYOUT } from '../src/core/audio/live/V2Meters';
import { planClubSpeakers } from '../src/core/spatial/v2/clubPlanner';
import { assignSpatialOutputChannels } from '../src/core/spatial/v2/channelMapping';
import { createSpatialPcmShared, SpatialPcmTransport } from '../src/core/spatial/v2/spatialPcmTransport';

interface StepMsg {
  type: string;
  step: number;
  /** RT-AUDIT-P0-004-F1: hörbarer Onset-Frame (Scheduler-Frame + Lookahead). */
  frame: number;
  time: number;
  swing: number;
  gate: number;
  secondsPerStep: number;
}

interface PortLike {
  onmessage: ((e: { data?: Record<string, unknown> }) => void) | null;
  postMessage: (msg: StepMsg | Record<string, unknown>) => void;
}

interface ProcessorInstance {
  port: PortLike;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}

type ProcessorCtor = new (options?: { processorOptions?: Record<string, unknown> }) => ProcessorInstance;

const SR = 48000;
const QUANTUM = 128;

let ProcessorCtor: ProcessorCtor | null = null;
let messages: StepMsg[] = [];

beforeAll(async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  g.sampleRate = SR;
  g.currentFrame = 0;
  g.currentTime = 0;
  g.AudioWorkletProcessor = class {
    port = {
      onmessage: null as unknown as PortLike['onmessage'],
      postMessage: () => {},
    };
  };
  g.registerProcessor = (_name: string, ctor: ProcessorCtor) => {
    ProcessorCtor = ctor;
  };

  await import('../src/audio/worklets/v2SinkProcessor.ts');
  expect(ProcessorCtor).not.toBeNull();
});

function createProcessor(): ProcessorInstance {
  if (!ProcessorCtor) throw new Error('v2SinkProcessor nicht geladen');
  messages = [];
  const p = new ProcessorCtor();
  (p.port as unknown as { postMessage: (m: StepMsg) => void }).postMessage = (m) => {
    messages.push(m as StepMsg);
  };
  return p;
}

function createMeasuredProcessor(): ProcessorInstance {
  if (!ProcessorCtor) throw new Error('v2SinkProcessor nicht geladen');
  messages = [];
  // PERF-P3-001/002: die Messung ist opt-in – hier explizit einschalten.
  const p = new ProcessorCtor({ processorOptions: { measure: true } });
  (p.port as unknown as { postMessage: (m: StepMsg) => void }).postMessage = (m) => {
    messages.push(m as StepMsg);
  };
  return p;
}

function runBlock(p: ProcessorInstance, frame: number): Float32Array[] {
  const g = globalThis as unknown as Record<string, number>;
  g.currentFrame = frame;
  g.currentTime = frame / SR;
  const output = [new Float32Array(QUANTUM), new Float32Array(QUANTUM)];
  const ok = p.process([], [output]);
  expect(ok).toBe(true);
  return output;
}

/** RT-AUDIT-P0-005: der Prozessor meldet zuerst seinen Mess-SAB – Step-Filter. */
function steps(): StepMsg[] {
  return messages.filter((m) => m.type === 'step');
}

describe('v2SinkProcessor (Phase 2 – AudioWorklet-Scheduler)', () => {
  it('120 BPM: meldet Step-Events sample-genau bei Frame 6000, 12000, …', () => {
    const p = createProcessor();
    p.port.onmessage?.({ data: { type: 'pattern', channel: 'channel1', steps: Array(16).fill(false) } });
    p.port.onmessage?.({ data: { type: 'transport', playing: true, bpm: 120, swing: 0, gate: 0.9, stepCount: 16 } });

    for (let b = 0; b < 120; b++) runBlock(p, b * QUANTUM);

    const sm = steps();
    expect(sm.length).toBeGreaterThanOrEqual(2);
    expect(sm[0]).toMatchObject({ type: 'step', step: 0 });
    // RT-AUDIT-P0-004-F1: `time`/`frame` sind auf den HÖRBAREN Onset gestempelt
    // (Scheduler-Frame + Mastering-Lookahead), nicht mehr auf den rohen
    // Scheduler-Frame.
    const look = v2MasteringLookaheadSamples(SR);
    expect(sm[0].frame).toBe(6000 + look);
    expect(Math.abs(sm[0].time - (6000 + look) / SR)).toBeLessThan(1e-9);
    expect(sm[1].step).toBe(1);
    expect(sm[1].frame - sm[0].frame).toBe(6000);
    expect(Math.abs(sm[1].time - sm[0].time - 6000 / SR)).toBeLessThan(1e-9);
  });

  it('aktives Pattern erzeugt den Burst exakt ab dem Step-Sample im Block', () => {
    const p = createProcessor();
    const pattern = Array(16).fill(false);
    pattern[0] = true;
    p.port.onmessage?.({ data: { type: 'pattern', channel: 'channel1', steps: pattern } });
    p.port.onmessage?.({ data: { type: 'transport', playing: true, bpm: 120, swing: 0, gate: 0.9, stepCount: 16 } });

    // Step 0 liegt bei Frame 6000. RT-AUDIT-P0-004: MAIN läuft durch den
    // Mastering-Limiter mit ECHTEM Lookahead (240 Samples @ 48 kHz) – der Burst
    // erscheint sample-genau bei 6000 + 240 = 6240 (49. Block, Offset 96).
    const outFrame = 6000 + v2MasteringLookaheadSamples(SR);
    const block = Math.floor(outFrame / QUANTUM);
    const offset = outFrame - block * QUANTUM;
    for (let b = 0; b < block; b++) {
      const before = runBlock(p, b * QUANTUM);
      expect(before[0].every((v) => Math.abs(v) < 1e-7)).toBe(true);
    }
    const output = runBlock(p, block * QUANTUM);

    // Vor dem Offset im Block ist Stille; ab dem Offset (Sinus-Nulldurchgang am
    // Step-Sample) folgt unmittelbar der Burst.
    for (let i = 0; i < offset; i++) {
      expect(Math.abs(output[0][i])).toBeLessThan(1e-7);
    }
    const burst = output[0].subarray(offset);
    expect(burst.some((v) => Math.abs(v) > 0.01)).toBe(true);
  });
});

/**
 * PERF-P3-002: Die Max-Blockzeit laesst sich im AudioWorklet nicht ueber
 * `performance` messen (im Worklet-Scope nicht exponiert, per Spec). Massgeblich
 * ist deshalb der Audio-Frame-Zaehler: ein Sprung um mehr als einen Quantum
 * bedeutet eine verpasste Deadline. Das ist aufloesungsunabhaengig – anders als
 * `Date.now()` mit 1 ms Raster, wo selbst ein 10-ms-"Max" nur ein Artefakt war.
 *
 * Das Gate selbst (scripts/worklet-cpu-gate.cjs) ist ein manuelles Skript und
 * laeuft nicht im CI; diese Tests sind deshalb der Regressionsschutz.
 */
describe('v2SinkProcessor (PERF-P3-002 – Deadline-Treue ueber currentFrame)', () => {
  const stats = (): Record<string, number>[] =>
    messages.filter((m) => m.type === 'cpu-stats') as unknown as Record<string, number>[];

  it('meldet lueckenlose Bloecke als 0 verpasste Quanten', () => {
    const p = createMeasuredProcessor();
    for (let b = 0; b < 250; b++) runBlock(p, b * QUANTUM);

    const reports = stats();
    // Erster Block meldet sofort, danach bei jedem 250. Block.
    expect(reports.length).toBeGreaterThanOrEqual(2);
    const last = reports[reports.length - 1];
    expect(last.blocks).toBe(250);
    expect(last.missedQuanta).toBe(0);
    expect(last.maxGapQuanta).toBe(1);
    expect(last.stallEvents).toBe(0);
    expect(last.quantumFrames).toBe(QUANTUM);
  });

  it('zaehlt eine uebersprungene Quantengrenze als verpasste Deadline', () => {
    const p = createMeasuredProcessor();
    runBlock(p, 0); // Block 1: erster Bericht, noch keine Vergleichsbasis
    runBlock(p, 2 * QUANTUM); // Luecke von zwei Quanten -> eine verpasst
    for (let b = 3; b <= 250; b++) runBlock(p, b * QUANTUM);

    const reports = stats();
    const last = reports[reports.length - 1];
    expect(last.blocks).toBe(250);
    expect(last.missedQuanta).toBe(1);
    expect(last.maxGapQuanta).toBe(2);
    expect(last.stallEvents).toBe(1);
  });

  it('misst ohne measure:true gar nicht (kein Aufwand im Betrieb)', () => {
    const p = createProcessor();
    for (let b = 0; b < 30; b++) runBlock(p, b * QUANTUM);
    expect(stats().length).toBe(0);
    // Ohne Transport laufen keine Steps; der Prozessor meldet aber einmalig
    // seinen Mess-SAB (RT-AUDIT-P0-005) – und nichts anderes.
    expect(messages.filter((m) => m.type === 'meter-sab').length).toBe(1);
    expect(messages.every((m) => m.type === 'meter-sab')).toBe(true);
  });
});

/**
 * RT-AUDIT-P0-004-F1: Der hörbare Onset eines Step-Bursts liegt um den
 * Mastering-Lookahead HINTER dem Scheduler-Frame (die Masterkette verzögert das
 * Signal real). Die Step-Meldung an den Main-Thread muss exakt diesen hörbaren
 * Frame tragen (Variante A: Audio-Zeitachse unverändert, nur der gemeldete
 * Zeitstempel wird vorgezogen) – sonst liegen UI-Lauflicht/Capture 5 ms vor dem
 * Ton. Geprüft bei 44,1/48/96 kHz: gemeldeter Frame == Scheduler-Frame + L und
 * == nachweisbarer Onset im Ausgang (±0 Samples).
 */
describe('v2SinkProcessor (RT-AUDIT-P0-004-F1 – Step-Meldung auf hörbarem Onset)', () => {
  for (const rate of [44100, 48000, 96000]) {
    it(`${rate} Hz: gemeldeter Frame == hörbarer Onset (±0 Samples)`, () => {
      const g = globalThis as unknown as Record<string, number>;
      g.sampleRate = rate;
      messages = [];
      const p = new ProcessorCtor!();
      (p.port as unknown as { postMessage: (m: StepMsg) => void }).postMessage = (m) => { messages.push(m as StepMsg); };

      const pattern = Array(16).fill(false);
      pattern[0] = true;
      p.port.onmessage?.({ data: { type: 'pattern', channel: 'channel1', steps: pattern } });
      p.port.onmessage?.({ data: { type: 'transport', playing: true, bpm: 120, swing: 0, gate: 0.9, stepCount: 16 } });

      // Unabhängige Referenz: derselbe Scheduler ohne Lookahead-Stempel liefert
      // den rohen Scheduler-Frame des ersten Steps.
      const refClock = new V2SampleClock({ sampleRate: rate, stepCount: 16, bpm: 120, swing: 0, gate: 0.9 });
      refClock.playing = true;
      const refOut: V2ScheduledStep[] = [];
      let schedulerFrame = -1;
      const look = v2MasteringLookaheadSamples(rate);
      const maxBlocks = Math.ceil((rate * 0.125 + look) / QUANTUM) + 4;

      let onsetBlockOutput: Float32Array | null = null;
      for (let b = 0; b < maxBlocks; b++) {
        g.currentFrame = b * QUANTUM;
        g.currentTime = (b * QUANTUM) / rate;
        const out = [new Float32Array(QUANTUM), new Float32Array(QUANTUM)];
        expect(p.process([], [out])).toBe(true);

        // Referenz-Scheduler über denselben Blockbereich mitlaufen lassen.
        if (schedulerFrame < 0 && refClock.processBlockInto(b * QUANTUM, QUANTUM, refOut) > 0) {
          schedulerFrame = refOut[0].frame;
        }

        if (steps().length > 0 && schedulerFrame >= 0) {
          const reported = steps()[0].frame;
          const block = Math.floor(reported / QUANTUM);
          if (b === block) { onsetBlockOutput = out[0]; break; }
        }
      }

      expect(steps()[0]).toMatchObject({ type: 'step', step: 0 });
      expect(schedulerFrame).toBeGreaterThan(0);
      // (1) Stempel ist exakt Scheduler-Frame + Lookahead.
      expect(steps()[0].frame).toBe(schedulerFrame + look);
      // (2) In genau diesem Block liegt der Onset an derselben Stelle:
      //     davor Stille, ab dem gemeldeten Frame Signal (sample-genau, ±0).
      expect(onsetBlockOutput).not.toBeNull();
      const reported = steps()[0].frame;
      const block = Math.floor(reported / QUANTUM);
      const offset = reported - block * QUANTUM;
      const out = onsetBlockOutput!;
      expect(block).toBeGreaterThan(0);
      for (let i = 0; i < offset; i++) expect(Math.abs(out[i])).toBeLessThan(1e-7);
      expect(out.subarray(offset).some((v) => Math.abs(v) > 0.01)).toBe(true);
    });
  }
});

/** RT-AUDIT-P1-017: Echte Per-Kanal-Pegel im Mess-SAB */
describe('RT-AUDIT-P1-017 – Echte Per-Kanal-Pegel im V2-Sink-Mess-SAB', () => {
  const SR = 48000;
  const QUANTUM = 128;

  function createMeasuredProcessor(): ProcessorInstance {
    if (!ProcessorCtor) throw new Error('v2SinkProcessor nicht geladen');
    messages = [];
    const p = new ProcessorCtor({ processorOptions: { measure: true } });
    (p.port as unknown as { postMessage: (m: StepMsg) => void }).postMessage = (m) => {
      messages.push(m as StepMsg);
    };
    return p;
  }

  function runBlock(p: ProcessorInstance, frame: number): Float32Array[] {
    const g = globalThis as unknown as Record<string, number>;
    g.currentFrame = frame;
    g.currentTime = frame / SR;
    const output = [new Float32Array(QUANTUM), new Float32Array(QUANTUM)];
    const ok = p.process([], [output]);
    expect(ok).toBe(true);
    return output;
  }

  function meterSabMessages(): { sab: ArrayBuffer; index: number }[] {
    return messages.filter((m: any) => m.type === 'meter-sab').map((m: any, i: number) => ({ sab: m.sab, index: i }));
  }

  it('SAB enthält channelPeak[8], channelRms[8], channelTruePeak[8] nach Render mit aktiven Kanälen', () => {
    const p = createMeasuredProcessor();
    p.port.onmessage?.({ data: { type: 'transport', playing: true, bpm: 120, swing: 0, gate: 0.9, stepCount: 16 } });
    for (let c = 1; c <= 8; c++) {
      p.port.onmessage?.({ data: { type: 'pattern', channel: `channel${c}`, steps: Array(16).fill(true) } });
    }
    for (let b = 0; b < 10; b++) runBlock(p, b * QUANTUM);
    const meterMsgs = meterSabMessages();
    expect(meterMsgs.length).toBeGreaterThan(0);
    expect(METER_LAYOUT.COUNT).toBe(169);
    const sabView = new Float32Array(meterMsgs[0].sab);
    // channelPeak[8] bei Indizes 145-152
    for (let i = 0; i < 8; i++) {
      expect(sabView[145 + i]).toBeGreaterThanOrEqual(0);
      expect(sabView[145 + i]).toBeLessThanOrEqual(1);
    }
    // channelRms[8] bei Indizes 153-160
    for (let i = 0; i < 8; i++) {
      expect(sabView[153 + i]).toBeGreaterThanOrEqual(0);
      expect(sabView[153 + i]).toBeLessThanOrEqual(1);
    }
    // channelTruePeak[8] bei Indizes 161-168
    for (let i = 0; i < 8; i++) {
      expect(sabView[161 + i]).toBeGreaterThanOrEqual(0);
      expect(sabView[161 + i]).toBeLessThanOrEqual(1);
    }
  });

  it('SAB enthält channelPeak[8], channelRms[8], channelTruePeak[8] auch bei stillen Kanälen', () => {
    const p = createMeasuredProcessor();
    p.port.onmessage?.({ data: { type: 'transport', playing: true, bpm: 120, swing: 0, gate: 0.9, stepCount: 16 } });
    for (let b = 0; b < 10; b++) runBlock(p, b * QUANTUM);
    const meterMsgs = meterSabMessages();
    expect(meterMsgs.length).toBeGreaterThan(0);
    expect(METER_LAYOUT.COUNT).toBe(169);
    const sabView = new Float32Array(meterMsgs[0].sab);
    for (let i = 0; i < 8; i++) {
      expect(sabView[145 + i]).toBeGreaterThanOrEqual(0);
      expect(sabView[145 + i]).toBeLessThanOrEqual(0.01);
    }
    for (let i = 0; i < 8; i++) {
      expect(sabView[153 + i]).toBeGreaterThanOrEqual(0);
      expect(sabView[153 + i]).toBeLessThanOrEqual(0.01);
    }
    for (let i = 0; i < 8; i++) {
      expect(sabView[161 + i]).toBeGreaterThanOrEqual(0);
      expect(sabView[161 + i]).toBeLessThanOrEqual(0.01);
    }
  });
});

it('captures real sources through the side tap without changing the monitor samples', async () => {
  const { BackendMainSourceRing } = await import('../src/core/audio/backendMainSourceTap');
  const captured = createProcessor(), plain = createProcessor();
  const ring = new BackendMainSourceRing(); ring.enable('channel4', true);
  captured.port.onmessage?.({ data: { type: 'backend-source-ring', buffer: ring.buffer } });
  const trigger = { type: 'synth-trigger', channel: 'channel4', velocity: .8 };
  captured.port.onmessage?.({ data: trigger }); plain.port.onmessage?.({ data: trigger });
  let energy = 0;
  for (let n = 0; n < 20; n++) {
    const global = globalThis as unknown as Record<string, unknown>;
    global.currentFrame = n * 128; global.currentTime = n * 128 / SR;
    const a = [[new Float32Array(128), new Float32Array(128)]], b = [[new Float32Array(128), new Float32Array(128)]];
    captured.process([], a); plain.process([], b); expect(a).toEqual(b);
    const block = ring.read('channel4', SR)!;
    energy += block.channels[0].reduce((sum, x) => sum + x * x, 0);
  }
  expect(energy).toBeGreaterThan(0);
});


it('publishes source PCM to the selected Spatial speaker while preserving the stereo output', () => {
  (globalThis as unknown as Record<string, number>).sampleRate = SR;
  const processor = createProcessor();
  const send = (data: Record<string, unknown>) => processor.port.onmessage?.({ data });
  const plan = assignSpatialOutputChannels(planClubSpeakers({ widthM: 8, depthM: 6, satellites: 12 }));
  const speaker = plan.satellites.find(({ id }) => id === 'front-2')!;
  const shared = createSpatialPcmShared(12, SR);
  const reader = new SpatialPcmTransport(shared);
  send({ type: 'spatial-pcm-transport', shared, spatialPlan: plan });
  expect(messages).toContainEqual({ type: 'spatial-pcm-ready', channels: 12 });
  send({ type: 'spatial-track-position', channel: 'channel1', position: speaker.positionM });
  send({ type: 'test-tone', active: true, freq: 440, amplitude: 0.2 });

  let stereo: Float32Array[] = [];
  for (let block = 0; block < 16; block++) stereo = runBlock(processor, block * QUANTUM);
  const spatial = reader.consume();
  const peaks = spatial.map(channel => Math.max(...channel.map(Math.abs)));
  expect(Math.max(...stereo[0].map(Math.abs))).toBeGreaterThan(0.01);
  expect(peaks[speaker.outputChannel!], JSON.stringify({ peaks, messages: messages.filter(m => m.type.includes('error')) })).toBeGreaterThan(0.01);
  expect(peaks.filter((peak) => peak > 0.00001)).toHaveLength(1);

  send({ type: 'spatial-pcm-disable' });
  const dry = runBlock(processor, 16 * QUANTUM);
  expect(Math.max(...dry[0].map(Math.abs))).toBeGreaterThan(0.01);
  expect(reader.consume().every(channel => channel.every(sample => sample === 0))).toBe(true);
});

describe('Pult-Titel und Einzelklänge (2026-12-22)', () => {
  const render = (p: ProcessorInstance, from: number, blocks: number): number => {
    let peak = 0;
    for (let b = from; b < from + blocks; b++) for (const v of runBlock(p, b * QUANTUM)[0]) peak = Math.max(peak, Math.abs(v));
    return peak;
  };

  it('wer nur ein Plugin hält, hört dessen Muster zum Transport des DJ – nie fremde Muster', () => {
    const own = createProcessor(), foreign = createProcessor();
    for (const p of [own, foreign]) {
      const send = (data: Record<string, unknown>) => p.port.onmessage?.({ data });
      send({ type: 'sample-load', id: 's', left: new Float32Array(2000).fill(0.4), right: null, sourceRate: SR });
      send({ type: 'sample-assign', channel: 'channel3', id: 's' });
      send({ type: 'pattern', channel: 'channel3', steps: Array(16).fill(true) });
      send({ type: 'own-sources', ownSources: p === own ? ['channel3'] : ['channel5'] });
      send({ type: 'follow-transport', playing: true, bpm: 120, stepCount: 16, followPosition: 0, followFrame: 0, transportEpoch: 1 });
    }
    expect(render(own, 0, 120)).toBeGreaterThan(0.05);
    expect(render(foreign, 0, 120)).toBeLessThan(1e-6);
    // STOP des DJ hält auch das eigene Muster an.
    own.port.onmessage?.({ data: { type: 'follow-transport', playing: false, bpm: 120, stepCount: 16, followPosition: 0, followFrame: 0, transportEpoch: 1 } });
    render(own, 120, 60);
    expect(render(own, 180, 120)).toBeLessThan(1e-3);
  });

  it('Ausgang 2 trägt den reinen Main: ohne Vorhören, Hörpegel und Klick', () => {
    const p = createProcessor();
    const send = (data: Record<string, unknown>) => p.port.onmessage?.({ data });
    send({ type: 'sample-load', id: 's', left: new Float32Array(SR).fill(0.4), right: null, sourceRate: SR });
    for (const channel of ['channel3', 'channel4']) send({ type: 'sample-assign', channel, id: 's' });
    // channel3 ist im Main, channel4 nur im Vorhören; der Hörpegel des Main steht hier auf 0.
    send({ type: 'monitor-plan', plan: { mainMonitorGain: 0, cueGain: 1, soloTrack: null, cueTracks: { channel3: 0, channel4: 1 } } });
    send({ type: 'gain-db', channel: 'channel4', db: -120 });
    const peaks = (channel: string, from: number) => {
      send({ type: 'sample-trigger', channel, velocity: 1 });
      const peak = [0, 0];
      for (let b = from; b < from + 60; b++) {
        const global = globalThis as unknown as Record<string, number>;
        global.currentFrame = b * QUANTUM; global.currentTime = (b * QUANTUM) / SR;
        const out = [0, 1, 2].map(() => [new Float32Array(QUANTUM), new Float32Array(QUANTUM)]);
        p.process([], out);
        [0, 2].forEach((o, i) => { for (const v of out[o][0]) peak[i] = Math.max(peak[i], Math.abs(v)); });
      }
      send({ type: 'sample-stop', channel });
      render(p, from + 60, 60);
      return peak;
    };
    render(p, 0, 60);
    const [heard, main] = peaks('channel3', 60);
    expect(heard).toBeLessThan(1e-3); expect(main).toBeGreaterThan(0.1);
    const [cue, clean] = peaks('channel4', 200);
    expect(cue).toBeGreaterThan(0.05); expect(clean).toBeLessThan(1e-3);
  });

  it('STOP hält auch einen laufenden Drum-Kit-Klang an', () => {
    const p = createProcessor();
    p.port.onmessage?.({ data: { type: 'sample-load', id: 'drum:x', left: new Float32Array(SR).fill(0.4), right: null, sourceRate: SR } });
    p.port.onmessage?.({ data: { type: 'one-shot', channel: 'channel3', id: 'drum:x', velocity: 1 } });
    expect(render(p, 0, 40)).toBeGreaterThan(0.05);
    p.port.onmessage?.({ data: { type: 'sample-stop', channel: 'channel3' } });
    render(p, 40, 60);
    expect(render(p, 100, 40)).toBeLessThan(1e-3);
  });

  it('drumsamplerMONK: Muster schlägt auf das Sample genau, mit Nachschlag, auch ab Schritt 17', () => {
    const p = createProcessor();
    const click = new Float32Array(8).fill(0.8);
    const steps = Array.from({ length: 32 }, (_, i) => (i === 0 ? [{ id: 'drum:x', gain: 1, delaySec: 0 }, { id: 'drum:x', gain: 0.5, delaySec: 0.03 }] : i === 20 ? [{ id: 'drum:x', gain: 1, delaySec: 0 }, { id: 'fehlt', gain: 1, delaySec: 0 }] : []));
    p.port.onmessage?.({ data: { type: 'sample-load', id: 'drum:x', left: click, right: null, sourceRate: SR } });
    p.port.onmessage?.({ data: { type: 'drum-pattern', channel: 'channel3', drums: steps } });
    p.port.onmessage?.({ data: { type: 'transport', playing: true, bpm: 120, transportEpoch: 1 } });
    const hits: number[] = [];
    let silent = SR;
    for (let b = 0; b < Math.ceil(2.7 * SR / QUANTUM); b++) {
      const left = runBlock(p, b * QUANTUM)[0];
      for (let i = 0; i < QUANTUM; i++) {
        if (Math.abs(left[i]) > 0.02) { if (silent > 200) hits.push(b * QUANTUM + i); silent = 0; } else silent++;
      }
    }
    expect(hits).toHaveLength(3);
    expect(hits[1] - hits[0]).toBe(0.03 * SR);
    expect(hits[2] - hits[0]).toBe(20 * 0.125 * SR);
  });

  it('▶ über den Steuer-Ring wartet nicht, wenn eine Port-Nachricht unlesbar ankam', () => {
    const p = createProcessor();
    const ring = ControlRing.create(16);
    p.port.onmessage?.({ data: { type: 'control-ring', ring: ring.buffers } });
    p.port.onmessage?.({ data: { type: 'sample-load', id: 't', left: new Float32Array(SR).fill(0.4), right: null, sourceRate: SR } });
    p.port.onmessage?.({ data: { type: 'sample-assign', channel: 'channel1', id: 't' } });
    // Vierte Nachricht: der Sink hat sie gezählt, der Prozessor kann sie nicht lesen (WebAssembly.Module).
    (p.port as unknown as { onmessageerror?: () => void }).onmessageerror?.();
    ring.push(CONTROL_OP.SAMPLE_TRIGGER, 0, 4, 1, 0, 0);
    expect(render(p, 0, 40)).toBeGreaterThan(0.05);
  });
});
