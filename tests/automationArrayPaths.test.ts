import { describe, expect, it } from 'vitest';
import { AutomationPlaybackEngine, readPath, writePath } from '../src/core/automation/automationPlayback';
import { ParameterCaptureStore, captureHolderWrite, commitCapturedAutomation, diffNumericLeaves } from '../src/core/automation/captureAutomation';
import { AUTOMATION_SECTION, mergeCapturedLane, numericParameterPaths, parameterPathLabel } from '../src/core/automation/automationSession';
import { AutomationReceiveRamp } from '../src/core/automation/receiveSmoothing';
import type { SharedClockState } from '../src/core/audio/live/sharedTransportClock';
import { BackendMainProcessors } from '../server/backendMainProcessors';
import { withLimiterOff } from './fixtures/limiterOff';
// Betreiber 2026-12-15: Master-Limiter standardmäßig an – diese Tests prüfen Stufen davor und schalten ihn ausdrücklich aus.

const channel = (fader: number) => ({ trim: 0, filter: 0, send: 0, pan: 0, fader, mute: false, xf: 'T' });
const desk = (faders: number[]) => ({ desk: { channels: faders.map(channel), xfd: 0.5 } });
const clock: SharedClockState = { playing: true, bpm: 120, anchorServerMs: 0, anchorStep: 0, stepCount: 16, epoch: 1 };
const FADER = 'desk.channels.3.fader';

describe('J4 Listenpfade (Pult-Kanalzüge)', () => {
  it('liest/schreibt per Index, ohne die Listenform zu ändern', () => {
    const s = desk([0.1, 0.2, 0.3, 0.4]);
    expect(readPath(s, FADER)).toBe(0.4);
    const next = writePath(s, FADER, 0.9)!;
    expect(Array.isArray((next.desk as { channels: unknown }).channels)).toBe(true);
    expect(readPath(next, FADER)).toBe(0.9);
    expect(readPath(s, FADER)).toBe(0.4);
    expect(writePath(s, 'desk.channels.9.fader', 1)).toBeNull();
    expect(readPath(s, 'desk.channels.03.fader')).toBeNull();
    expect(numericParameterPaths(s)).toContain(FADER);
    expect(parameterPathLabel(FADER)).toBe('Kanal 4 · fader');
  });

  it('Capture eines Kanalfaders → Lane → Wiedergabe', () => {
    const store = new ParameterCaptureStore();
    let prev: Record<string, unknown> = desk([0.5, 0.5, 0.5, 0.0]);
    for (let k = 1; k <= 8; k += 1) {
      const next = writePath(prev, FADER, k / 8)!;
      // Step = serverMs / 125 bei 120 BPM.
      expect(captureHolderWrite(store, { pluginId: 'mixer', userId: 'u1', lockOwner: 'u1', delegated: false, before: prev, after: next, serverMs: k * 125, clock })).toBe(1);
      prev = next;
    }
    expect(diffNumericLeaves(desk([0, 0]), desk([0, 1]))).toEqual([{ path: 'desk.channels.1.fader', value: 1 }]);
    const res = commitCapturedAutomation(store, { userId: 'u1', lockOwner: 'u1', nowMs: 2000, request: { pluginId: 'mixer', path: FADER, fromStep: 0, toStep: 8, bpm: 120, min: 0, max: 1 } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const base = desk([0.5, 0.5, 0.5, 0.0]);
    const settings = { ...base, [AUTOMATION_SECTION]: mergeCapturedLane(base, res.result.lane, res.result.startStep, { timeBase: 'step', bpm: 120 }) };
    const map = new Map<string, Record<string, unknown>>([['mixer', settings]]);
    const sent: Record<string, unknown>[] = [];
    const t = { ms: 4 * 125 };
    const engine = new AutomationPlaybackEngine({
      readClock: () => clock, serverNowMs: () => t.ms, pluginIds: () => ['mixer'],
      readSettings: (id) => map.get(id) ?? null, isWriter: () => true,
      applyLocal: (id, s) => { map.set(id, s); }, send: (_id, s) => { sent.push(s); },
    }, { smoothingMs: 0 });
    engine.tick(0);
    const out = map.get('mixer')!;
    expect(readPath(out, FADER)).toBeCloseTo(0.5, 3);
    expect(readPath(out, 'desk.channels.2.fader')).toBe(0.5);
    expect(Array.isArray((out.desk as { channels: unknown }).channels)).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it('nur der Halter erfasst/übernimmt/spielt ab', () => {
    const store = new ParameterCaptureStore();
    const a = desk([0, 0, 0, 0]); const b = writePath(a, FADER, 1)!;
    const arg = { pluginId: 'mixer', before: a, after: b, serverMs: 125, clock };
    expect(captureHolderWrite(store, { ...arg, userId: 'u2', lockOwner: 'u1', delegated: false })).toBe(0);
    expect(captureHolderWrite(store, { ...arg, userId: 'u1', lockOwner: 'u1', delegated: true })).toBe(0);
    expect(captureHolderWrite(store, { ...arg, userId: 'u1', lockOwner: 'u1', delegated: false })).toBe(1);
    const req = { pluginId: 'mixer', path: FADER, fromStep: 0, toStep: 4, bpm: 120 };
    expect(commitCapturedAutomation(store, { userId: 'u2', lockOwner: 'u1', nowMs: 1000, request: req })).toEqual({ ok: false, reason: 'not-owner' });
    const sent: unknown[] = [];
    const engine = new AutomationPlaybackEngine({
      readClock: () => clock, serverNowMs: () => 500, pluginIds: () => ['mixer'],
      readSettings: () => ({ ...a, [AUTOMATION_SECTION]: { lanes: [{ id: 'l', nodeId: 'mixer', parameterId: FADER, min: 0, max: 1, defaultValue: 0, points: [{ timeSec: 0, value: 1 }], lengthSec: 16 }] } }),
      isWriter: () => false, applyLocal: () => sent.push(1), send: () => sent.push(2),
    });
    engine.tick(0);
    expect(sent).toEqual([]);
  });

  it('Empfänger-Glättung rampt den Kanalfader', () => {
    const lane = { lanes: [{ id: 'l', nodeId: 'mixer', parameterId: FADER, min: 0, max: 1, defaultValue: 0, points: [], lengthSec: 16 }] };
    const ramp = new AutomationReceiveRamp(100);
    const prev = { ...desk([0, 0, 0, 0]), [AUTOMATION_SECTION]: lane };
    const next = { ...desk([0, 0, 0, 1]), [AUTOMATION_SECTION]: lane };
    ramp.start(prev, next, 0);
    expect(readPath(ramp.frameAt(50), FADER)).toBeCloseTo(0.5, 5);
    expect(readPath(ramp.frameAt(100), FADER)).toBe(1);
  });
});

describe('J4 Backend-Main-Rampen', () => {
  const block = (n: number, v = 0.5) => new Map([['song', new Float32Array(2 * n).fill(v)]]);
  const on = (parameters: Record<string, unknown>) => ({ active: true, parameters, epoch: 1 });
  const maxJump = (a: Float32Array, b: Float32Array, ch: number) => {
    const all = [...a.filter((_, i) => i % 2 === ch), ...b.filter((_, i) => i % 2 === ch)];
    let m = 0; for (let i = 1; i < all.length; i += 1) m = Math.max(m, Math.abs(all[i] - all[i - 1]));
    return m;
  };

  it('spatial pan/width und sendSpatial ohne Blocksprung', () => {
    const p = withLimiterOff(new BackendMainProcessors(48000));
    const snap = (pan: number, send: number) => ({ mixer: on({ sources: { song: { sendSpatial: send } } }), spatial: on({ pan, width: 1 }) });
    const a = Float32Array.from(p.process(block(480), snap(0, 0)));
    const b = Float32Array.from(p.process(block(480), snap(1, 1)));
    // Ohne Rampe springt der rechte Kanal um 0,5 auf einen Schlag; 5 ms = 240 Samples.
    expect(maxJump(a, b, 0)).toBeLessThan(0.01);
    expect(maxJump(a, b, 1)).toBeLessThan(0.01);
    expect(b[2 * 479 + 1]).toBeCloseTo(0.5, 5);
  });

  it('DSP-Cutoff gleitet log. statt Blockstufe', () => {
    const p = withLimiterOff(new BackendMainProcessors(48000));
    const input = (off: number) => new Map([['song', Float32Array.from({ length: 960 }, (_, i) => Math.sin(2 * Math.PI * 3000 * (off + Math.floor(i / 2)) / 48000) * 0.3)]]);
    const snap = (cutoff: number) => ({ dsp: on({ depth: 0.01, cutoff, drive: 0 }) });
    p.process(input(0), snap(200));
    const b = p.process(input(480), snap(16000));
    // Erste Samples nach dem Wechsel noch gedämpft (Gleiten), Blockende offen.
    let early = 0; let late = 0;
    for (let i = 0; i < 40; i += 1) early = Math.max(early, Math.abs(b[2 * i]));
    for (let i = 400; i < 480; i += 1) late = Math.max(late, Math.abs(b[2 * i]));
    expect(early).toBeLessThan(late * 0.5);
  });
});
