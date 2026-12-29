import { describe, expect, it, vi } from 'vitest';
import { WebAudioMeasureRig } from '../src/audio/spatial/webAudioMeasureRig';
import { WebAudioSpatialOutput, type SinkAudioContext } from '../src/audio/spatial/webAudioSpatialOutput';
import { analyseSweep, logSweep, measurementToCsv, OCTAVE_BANDS, parseMicCalibration, PRE_S, runRoomMeasurement, TAIL_S, type MeasureChannel, type MeasureRig } from '../src/core/spatial/v2/roomMeasurement';
import { FakeSinkContext } from './helpers/spatialDeviceMocks';

const SR = 48000;
interface Speaker { delayMs: number; gain: number; sign?: 1 | -1; noise?: number; dead?: boolean; echo?: number }
const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 - 0.5; };

/** Raum im Rechner: Geräteverzug + Laufzeit (auch Bruchteile), Pegel, Reflexion, Rauschen. */
function record(sweep: Float32Array, s: Speaker, random: () => number, latencyMs = 63.4): { recording: Float32Array; stimulusAt: number } {
  const pre = Math.round(PRE_S * SR), recording = new Float32Array(pre + sweep.length + Math.round(TAIL_S * SR));
  const add = (delayMs: number, gain: number) => {
    const d = pre + delayMs / 1000 * SR, k = Math.floor(d), f = d - k;
    for (let i = 0; i < sweep.length; i++) { recording[i + k] += sweep[i] * gain * (1 - f); recording[i + k + 1] += sweep[i] * gain * f; }
  };
  if (!s.dead) { add(latencyMs + s.delayMs, s.gain * (s.sign ?? 1)); add(latencyMs + s.delayMs + 7, s.gain * (s.echo ?? 0.3)); }
  for (let i = 0; i < recording.length; i++) recording[i] += random() * (s.noise ?? 1e-4) + 0.01;
  return { recording, stimulusAt: pre };
}
function rig(speakers: Speaker[], change?: (call: number, s: Speaker) => Speaker): MeasureRig & { calls: number[] } {
  const random = rng(7), calls: number[] = [];
  return { sampleRate: SR, calls, async measure(channel, stimulus) { calls.push(channel); const s = speakers[channel]; return record(stimulus, change ? change(calls.length, s) : s, random); } };
}
const channelsFor = (speakers: Speaker[], subs = 0): MeasureChannel[] => speakers.map((s, index) => ({ index, id: index < speakers.length - subs ? `SAT0${index + 1}` : 'SUB01',
  speaker: `ls-${index + 1}`, role: index < speakers.length - subs ? 'satellite' : 'subwoofer', distanceM: 3 + s.delayMs * 0.343 }));
const run = (r: MeasureRig, channels: MeasureChannel[], extra: Partial<Parameters<typeof runRoomMeasurement>[0]> = {}) =>
  runRoomMeasurement({ rig: r, channels, positions: 1, peakDbfs: -30, signal: new AbortController().signal, nextPosition: async () => undefined, ...extra });

describe('Einmessen: eine Aufnahme', () => {
  const sweep = logSweep('satellite', SR, -30);
  it('Laufzeit, Pegel, Polarität; Reflexion und Gleichanteil stören nicht', () => {
    expect(sweep.reduce((m, x) => Math.max(m, Math.abs(x)), 0)).toBeLessThanOrEqual(10 ** (-30 / 20) + 1e-6);
    const random = rng(1);
    const read = (s: Speaker) => { const r = record(sweep, s, random); return analyseSweep(r.recording, r.stimulusAt, sweep, 'satellite', SR); };
    const a = read({ delayMs: 0, gain: 0.5 }), b = read({ delayMs: 4.25, gain: 0.25, sign: -1, echo: 0.9 });
    expect(a.problem).toBeNull(); expect(a.arrivalMs).toBeCloseTo(63.4, 1);
    expect(b.arrivalMs - a.arrivalMs).toBeCloseTo(4.25, 1);
    expect([a.polarity, b.polarity]).toEqual([1, -1]);
    const c = read({ delayMs: 0, gain: 0.25 });
    expect(a.levelDb - c.levelDb).toBeCloseTo(6.02, 1);
  });
  it('lehnt Übersteuerung, Rauschen, Stille und kaputte Werte ab', () => {
    const random = rng(2);
    const bad = (change: (x: Float32Array) => void, s: Speaker = { delayMs: 0, gain: 0.5 }) => { const r = record(sweep, s, random); change(r.recording); return analyseSweep(r.recording, r.stimulusAt, sweep, 'satellite', SR).problem; };
    expect(bad((x) => { x.fill(1, 30000, 30010); })).toBe('clipping');
    expect(bad(() => undefined, { delayMs: 0, gain: 0.5, dead: true })).toBe('noise');
    expect(bad(() => undefined, { delayMs: 0, gain: 0.5, noise: 0.5 })).toBe('noise');
    expect(bad((x) => { x[5] = NaN; })).toBe('invalid');
    expect(() => logSweep('satellite', SR, -6)).toThrow('Unsafe');
  });
  it('Kalibrierdatei: TXT, FRD, Komma; Unsinn wird abgelehnt; Kurve wirkt auf die Bänder', () => {
    const good = parseMicCalibration('* UMIK\n"Sens Factor =-1.2dB"\n20 0.5\n100\t0\n1000 0 12.5\n4000 -6\n8000 -6\n20000 -6');
    expect(good.ok && good.calibration.hz).toEqual([20, 100, 1000, 4000, 8000, 20000]);
    expect(parseMicCalibration('Freq;dB\n20;0,5\n50;0,1\n100;0\n200;0\n500;-0,3')).toMatchObject({ ok: true, calibration: { db: [0.5, 0.1, 0, 0, -0.3] } });
    expect(parseMicCalibration('20,1\n30,1\n40,1\n50,1\n60,1').ok).toBe(true);
    for (const t of ['', '1 2\n3 4', '20 0\n10 0\n30 0\n40 0\n50 0', '20 0\n30 90\n40 0\n50 0\n60 0', '20 0\n30 x\n40 0\n50 0\n60 0\n70 1']) expect(parseMicCalibration(t).ok).toBe(false);
    if (!good.ok) return;
    const r = record(sweep, { delayMs: 0, gain: 0.5, echo: 0 }, rng(3));
    const plain = analyseSweep(r.recording, r.stimulusAt, sweep, 'satellite', SR, OCTAVE_BANDS), cal = analyseSweep(r.recording, r.stimulusAt, sweep, 'satellite', SR, OCTAVE_BANDS, good.calibration);
    expect(cal.bandsDb[6] - plain.bandsDb[6]).toBeCloseTo(6, 1); expect(cal.bandsDb[1] - plain.bandsDb[1]).toBeCloseTo(0, 1);
  });
});

describe('Einmessen: ganzer Raum', () => {
  it('findet Laufzeit, Pegel und Verpolung und schlägt nur Absenken/Verzögern vor', async () => {
    const speakers: Speaker[] = [{ delayMs: 0, gain: 0.5 }, { delayMs: 3, gain: 0.35 }, { delayMs: 1.5, gain: 0.5, sign: -1 }, { delayMs: 2, gain: 0.5 }, { delayMs: 1, gain: 0.5 }];
    const r = rig(speakers), result = await run(r, channelsFor(speakers, 1));
    expect(result.speakers.every((s) => s.valid)).toBe(true);
    expect(result.speakers.slice(0, 4).map((s) => s.delayMs!)).toEqual([0, 3, 1.5, 2].map((v) => expect.closeTo(v, 1)));
    expect(result.speakers[2].notes).toContain('verpolt');
    const c = result.proposal!.channels;
    expect([c.SAT01, c.SAT02, c.SAT03].map((x) => x.delayMs)).toEqual([3, 0, 1.5].map((v) => expect.closeTo(v, 1)));
    expect([c.SAT01.trimDb, c.SAT02.trimDb]).toEqual([expect.closeTo(-3.1, 1), expect.closeTo(0, 5)]);
    expect([c.SAT01.polarity, c.SAT03.polarity]).toEqual([1, -1]);
    expect(Object.values(c).every((x) => x.trimDb <= 0 && x.delayMs >= 0)).toBe(true);
    // Drei Wiederholungen je Kanal, Bezug vorn und hinten.
    expect(r.calls).toEqual([0, 0, 0, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 0, 0, 0]);
    expect(measurementToCsv(result).trim().split('\n')).toHaveLength(7);
  }, 30000);
  it('einzelner Ausreißer wird wiederholt; toter oder vertauschter Lautsprecher ergibt keinen Vorschlag', async () => {
    const speakers: Speaker[] = [{ delayMs: 0, gain: 0.5 }, { delayMs: 1, gain: 0.5 }];
    const once = rig(speakers, (n, s) => (n === 5 ? { ...s, noise: 0.6 } : s));
    expect((await run(once, channelsFor(speakers))).proposal).not.toBeNull();
    expect(once.calls.filter((c) => c === 1)).toHaveLength(4);
    const dead = await run(rig([speakers[0], { ...speakers[1], dead: true }]), channelsFor(speakers));
    expect(dead.speakers[1]).toMatchObject({ valid: false, delayMs: null }); expect(dead.proposal).toBeNull();
    const swapped = await run(rig([speakers[0], { delayMs: 9, gain: 0.5 }]), channelsFor(speakers));
    expect(swapped.speakers[1].notes.join()).toContain('falscher Lautsprecher'); expect(swapped.proposal).toBeNull();
  }, 30000);
  it('verlorener Zeitbezug, toter Bezug und Abbruch beenden die Messung', async () => {
    const speakers: Speaker[] = [{ delayMs: 0, gain: 0.5 }, { delayMs: 1, gain: 0.5 }], ch = channelsFor(speakers);
    await expect(run(rig(speakers, (n, s) => (n > 6 ? { ...s, delayMs: s.delayMs + 5 } : s)), ch)).rejects.toThrow('Zeitbezug');
    await expect(run(rig([{ ...speakers[0], dead: true }, speakers[1]]), ch)).rejects.toThrow('Bezugslautsprecher');
    const abort = new AbortController();
    await expect(run(rig(speakers, (n, s) => { if (n === 2) abort.abort(); return s; }), ch, { signal: abort.signal })).rejects.toThrow();
  }, 30000);
  it('mehrere Positionen mitteln den Pegel, Laufzeit bleibt vom Hörplatz', async () => {
    const speakers: Speaker[] = [{ delayMs: 0, gain: 0.5 }, { delayMs: 1, gain: 0.5 }], at: number[] = [];
    const r = await run(rig(speakers, (n, s) => (n > 9 && s === speakers[1] ? { ...s, gain: 0.25, delayMs: 3 } : s)), channelsFor(speakers), { positions: 2, nextPosition: async (p) => { at.push(p); } });
    expect(at).toEqual([1, 2]); expect(r.speakers[1].delayMs).toBeCloseTo(1, 1);
    expect(r.speakers[0].levelDb! - r.speakers[1].levelDb!).toBeCloseTo(2.04, 1);
  }, 30000);
});

describe('Mess-Aufbau im Browser', () => {
  const config = { deviceId: 'k', logicalChannels: 12 as const, subs: 0 as const, sampleRate: SR, blockSize: 1024, channelMap: Array.from({ length: 12 }, (_, i) => 11 - i) };
  const open = async (read: (from: number, n: number) => Float32Array | null) => {
    const ctx = new FakeSinkContext(SR, { d: 32 }), close = vi.fn();
    const buffer = ctx.createBufferSource.bind(ctx);
    ctx.createBufferSource = () => Object.assign(buffer(), { stop: vi.fn(), disconnect: vi.fn() });
    const out = new WebAudioSpatialOutput({ key: 'k', label: 'K', deviceId: 'd' }, () => ctx as unknown as SinkAudioContext);
    return { ctx, close, rig: await WebAudioMeasureRig.open(out, config, '', async () => ({ read, close })) };
  };
  it('spielt nur auf dem zugeordneten Anschluss und liest genau das Zeitfenster', async () => {
    const asked: number[][] = [];
    const t = await open((from, n) => { asked.push([from, n]); return asked.length < 2 ? null : new Float32Array(n); });
    const sweep = new Float32Array(100).fill(0.1), r = await t.rig.measure(2, sweep, new AbortController().signal);
    const { when, channels } = t.ctx.played[0];
    expect(channels.map((c) => c.some((x) => x !== 0)).indexOf(true)).toBe(9); expect(channels.filter((c) => c.some((x) => x !== 0))).toHaveLength(1);
    expect(asked[1][0]).toBe(Math.round(when * SR) - r.stimulusAt); expect(r.stimulusAt).toBe(PRE_S * SR);
    await t.rig.close(); expect(t.close).toHaveBeenCalledTimes(1); expect(t.ctx.state).toBe('closed');
  });
  it('Abbruch und verlorenes Gerät beenden sofort', async () => {
    const t = await open(() => null), abort = new AbortController();
    setTimeout(() => abort.abort(), 20);
    await expect(t.rig.measure(0, new Float32Array(10), abort.signal)).rejects.toThrow();
    t.ctx.sinkId = '';
    await expect(t.rig.measure(0, new Float32Array(10), new AbortController().signal)).rejects.toThrow('Device lost');
    await expect(t.rig.measure(12, new Float32Array(10), new AbortController().signal)).rejects.toThrow('Invalid');
    await t.rig.close();
  });
  it('kein Mikrofon: Gerät wird wieder freigegeben', async () => {
    const ctx = new FakeSinkContext(SR, { d: 32 });
    const out = new WebAudioSpatialOutput({ key: 'k', label: 'K', deviceId: 'd' }, () => ctx as unknown as SinkAudioContext);
    await expect(WebAudioMeasureRig.open(out, config, '', async () => { throw new Error('kein Mikrofon'); })).rejects.toThrow('kein Mikrofon');
    expect(ctx.state).toBe('closed');
  });
});
