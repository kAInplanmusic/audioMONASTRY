import { describe, expect, it, beforeEach } from 'vitest';
import {
  WorkletWatchdog,
  guardProcessorBlock,
  PROCESSOR_WATCHDOG_PLUGINS,
  PROCESSOR_WATCHDOG_CLIP_LEVEL,
} from '../src/core/audio/live/workletWatchdog';
import { isWatchdogChannel, watchdogChannelOf, watchdogPluginOf, canResetWatchdog, watchdogPluginNotice } from '../src/core/audio/live/watchdogNotice';
import { V2MonitorGraph } from '../src/core/audio/V2MonitorGraph';
import { DynamicsNode } from '../src/core/audio/nodes/processingNodes';
import { HighQualityReverb } from '../src/core/dsp/hqReverb';
import { PluginTimeBudget, resolveFineClock } from '../src/core/audio/live/pluginTimeBudget';
import { encodeMissingByTrack, recordBackendMainGaps, backendMainGapStats, resetBackendMainGapStats } from '../src/core/audio/backendMainGapStats';

const SR = 48000;
const N = 128;

describe('K1 (b): Watchdog für Prozessor-Worklets', () => {
  it('guardProcessorBlock: NaN im Ausgang → Eingang durch (transparent), einmalige Meldung', () => {
    const wd = new WorkletWatchdog(4, SR, N, 200, PROCESSOR_WATCHDOG_CLIP_LEVEL);
    const input = [new Float32Array(N).fill(0.3), new Float32Array(N).fill(-0.3)];
    const output = [new Float32Array(N).fill(0.1), new Float32Array(N).fill(0.1)];
    output[0][5] = Number.NaN;
    expect(guardProcessorBlock(wd, 1, input, output)).toBe(true);
    expect(output[0][5]).toBeCloseTo(0.3);
    expect(output[1][0]).toBeCloseTo(-0.3);
    expect(wd.takeReport()).toBe(1);
    expect(wd.takeReport()).toBe(-1);
  });

  it('Prozessor-Schwelle: EQ-Boost über 0 dBFS löst nicht aus, Dauer über +12 dBFS schon', () => {
    const wd = new WorkletWatchdog(1, SR, N, 200, PROCESSOR_WATCHDOG_CLIP_LEVEL);
    const hot = [new Float32Array(N).fill(2)];
    for (let i = 0; i < 1000; i++) expect(wd.check(0, hot, N)).toBe(false);
    const broken = [new Float32Array(N).fill(5)];
    let tripped = false;
    for (let i = 0; i < 1000 && !tripped; i++) tripped = wd.check(0, broken, N);
    expect(tripped).toBe(true);
  });

  it('Standard-Quellschwelle bleibt 1,0 (unverändert)', () => {
    expect(new WorkletWatchdog(1, SR, N).clipLevel).toBe(1);
  });

  it('Kanal-/Plugin-Zuordnung, Meldung und Reset-Recht für Prozessoren', () => {
    for (const id of PROCESSOR_WATCHDOG_PLUGINS) {
      expect(isWatchdogChannel(id)).toBe(true);
      expect(watchdogPluginOf(id)).toBe(id);
      expect(watchdogChannelOf(id)).toBe(id);
    }
    expect(isWatchdogChannel('mixer')).toBe(false);
    expect(watchdogPluginNotice('master', 'nan')).toContain('masterMONK');
    const deps = (owner: string) => ({ lockOwner: (p: string) => (p === 'eq' ? owner : null), delegationValid: () => false });
    expect(canResetWatchdog('eq', 'u1', deps('u1'))).toBe(true);
    expect(canResetWatchdog('eq', 'u2', deps('u1'))).toBe(false);
  });

  it('V2MonitorGraph: NaN im Master-EQ → EQ im Bypass, Main bleibt endlich, Reset hebt auf', () => {
    const g = new V2MonitorGraph(SR, N);
    const src = [new Float32Array(N).fill(0.25), new Float32Array(N).fill(0.25)];
    g.setSourceBuffer('channel1', src);
    const ctx = { sampleRate: SR, bufferSize: N, currentTime: 0, quantum: N / SR } as never;
    g.render(ctx);
    // Defekten EQ simulieren: sein Ausgang enthält NaN (Upstream bereinigt Quellen schon).
    let poison = true;
    const eq = g.masterEq as unknown as { process: (c: unknown) => void; outputs: { buffer: Float32Array[] | null }[] };
    const orig = eq.process.bind(eq);
    eq.process = (c) => { orig(c); if (poison && eq.outputs[0].buffer) eq.outputs[0].buffer[0][3] = Number.NaN; };
    g.render(ctx);
    const eqIdx = PROCESSOR_WATCHDOG_PLUGINS.indexOf('eq');
    expect(g.processorWatchdog.isBypassed(eqIdx)).toBe(true);
    expect(g.processorWatchdog.takeReport()).toBe(eqIdx);
    for (let i = 0; i < 20; i++) {
      const r = g.render(ctx);
      for (const ch of r.main ?? []) for (const x of ch) expect(Number.isFinite(x)).toBe(true);
    }
    poison = false;
    g.resetProcessorWatchdog('eq');
    g.render(ctx);
    expect(g.processorWatchdog.isBypassed(eqIdx)).toBe(false);
  });
});

describe('K1: Dynamik und Hall erholen sich nach ungültigen Werten', () => {
  it.each([Number.NaN, Number.POSITIVE_INFINITY])('Kompressor klingt nach einem Block mit %s wieder wie vorher', (bad) => {
    const node = new DynamicsNode('d');
    node.setEnabled(true);
    const input = new Float32Array(N);
    node.inputs[0].connections[0] = { buffer: [input] } as never;
    const run = (value: number, at = -1) => {
      input.fill(value);
      if (at >= 0) input[at] = bad;
      node.process({ sampleRate: SR, bufferSize: N, currentTime: 0, quantum: N / SR } as never);
      return node.outputs[0].buffer![0].slice();
    };
    for (let i = 0; i < 200; i++) run(0.5);
    const before = run(0.5)[N - 1];
    expect(run(0.5, 7).every(Number.isFinite)).toBe(true);
    let last = 0;
    for (let i = 0; i < 200; i++) last = run(0.5)[N - 1];
    expect(before).toBeGreaterThan(0.1);
    expect(last).toBeCloseTo(before, 5);
  });

  it('Hall: ein Überlauf verklingt, danach gleiche Fahne wie ein frischer Hall', () => {
    const hall = new HighQualityReverb({ sampleRate: SR, mix: 1, decayS: 0.2 });
    hall.process(new Float32Array(N).fill(3.4e38));
    hall.process(new Float32Array(SR * 12));
    const impulse = new Float32Array(SR / 2);
    impulse[0] = 1;
    const out = hall.process(impulse);
    const ref = new HighQualityReverb({ sampleRate: SR, mix: 1, decayS: 0.2 }).process(impulse);
    expect(ref.some((v) => v !== 0)).toBe(true);
    for (let i = 0; i < out.length; i += 7) expect(out[i]).toBeCloseTo(ref[i], 5);
  });
});

describe('K1 (a): Zeitbudget je Plugin', () => {
  it('ohne Feintimer: keine Messung, keine erfundene Zahl', () => {
    expect(resolveFineClock(null)).toBeNull();
    let t = 0;
    expect(resolveFineClock({ now: () => (t += 1) })).toBeNull(); // 1-ms-Timer abgelehnt
    const tb = new PluginTimeBudget(2, null, SR, N);
    tb.begin(0); tb.end(0);
    expect(tb.available).toBe(false);
    expect(tb.maxMs[0]).toBe(0);
  });

  it('mit Feintimer: Überschreitung des Knotenbudgets wird gezählt', () => {
    let t = 0;
    const clock = () => t;
    const tb = new PluginTimeBudget(1, clock, SR, N, 0.25); // 0,667 ms
    tb.begin(0); t += 0.2; tb.end(0);
    expect(tb.overruns[0]).toBe(0);
    tb.begin(0); t += 1; tb.end(0);
    expect(tb.overruns[0]).toBe(1);
    expect(tb.maxMs[0]).toBeCloseTo(1);
    let u = 0;
    expect(resolveFineClock({ now: () => (u += 0.005) })).not.toBeNull();
  });
});

describe('3.1: Lücken je Quelle', () => {
  beforeEach(() => resetBackendMainGapStats());
  it('Server kodiert Map, Client kumuliert je Quelle', () => {
    const enc = encodeMissingByTrack(new Map([['drop', 12], ['song', 0], ['bad', Number.NaN]]));
    expect(enc).toEqual({ drop: 12, song: 0 });
    recordBackendMainGaps({ type: 'chunk', missingByTrack: enc });
    recordBackendMainGaps({ type: 'chunk', missingByTrack: { drop: 3, song: -1 } });
    recordBackendMainGaps({ type: 'chunk' });
    expect(backendMainGapStats()).toEqual([
      { id: 'drop', missingSamples: 15, blocksWithGap: 2 },
      { id: 'song', missingSamples: 0, blocksWithGap: 0 },
    ]);
  });
});
