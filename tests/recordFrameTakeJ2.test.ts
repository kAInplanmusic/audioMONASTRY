// @vitest-environment node
/**
 * TODO I2/J2/J3 · recordMONK frame-genau:
 *  - Capture-Ring trägt den Kontext-Frame (echter captureTapProcessor),
 *  - Take aus dem Ring: gemessener erster Frame, Eins/Punch frame-genau,
 *  - Punch-out-Marke im echten v2SinkProcessor (einmalige Meldung),
 *  - letzte 16 Takte Eingaben als SMF.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CAPTURE_HEADER_LENGTH, captureContextOffset, initCaptureHeader, readCaptureSince, writeCaptureBlock,
} from '../src/core/capture/captureRing';
import { FrameTakeRecorder, takeWindow, type FrameTakeSource } from '../src/core/capture/frameTake';
import { FrameMark } from '../src/core/audio/live/frameMark';
import { buildRetroMidi, retroMidiWindow } from '../src/core/capture/retroMidi';
import type { CaptureEvent } from '../src/core/capture/eventCaptureLog';
import { audioMimeForExt } from '../server/routes/uploadRoutes';

const N = 128;

function makeRing(frames: number) {
  const header = new Int32Array(new SharedArrayBuffer(CAPTURE_HEADER_LENGTH * 4));
  initCaptureHeader(header, frames, 1000);
  return { ringL: new Float32Array(frames), ringR: new Float32Array(frames), header };
}

/** Quelle über den echten Ring; `write(ctxFrame)` schreibt einen Block mit Signal f(frame). */
function ringSource(cap: number, sig: (frame: number) => number) {
  const { ringL, ringR, header } = makeRing(cap);
  const bl = new Float32Array(N);
  const src: FrameTakeSource & { write(ctxFrame: number): void } = {
    sampleRate: 1000,
    totalFrames: () => Number(Atomics.load(header, 1) >>> 0),
    contextOffset: () => captureContextOffset(header),
    readSince: (t) => readCaptureSince(ringL, ringR, header, t, N),
    write(ctxFrame) {
      for (let i = 0; i < N; i++) bl[i] = sig(ctxFrame + i);
      writeCaptureBlock(ringL, ringR, header, bl, null, N, ctxFrame);
    },
  };
  return src;
}

describe('Capture-Ring · Kontext-Frame', () => {
  it('Versatz = Kontext-Frame − Zähler; ohne Frame unbekannt', () => {
    const { ringL, ringR, header } = makeRing(1024);
    expect(captureContextOffset(header)).toBeNull();
    writeCaptureBlock(ringL, ringR, header, null, null, N);
    expect(captureContextOffset(header)).toBeNull();
    writeCaptureBlock(ringL, ringR, header, null, null, N, 5 * 2 ** 32 + 777);
    expect(captureContextOffset(header)).toBe(5 * 2 ** 32 + 777 - N);
  });

  it('readCaptureSince: lückenlos ab Zähler, meldet überschriebene Frames', () => {
    const src = ringSource(512, (f) => f);
    for (let b = 0; b < 3; b++) src.write(1000 + b * N);
    const r = readCaptureSince(...(() => { const x = makeRing(1); return [x.ringL, x.ringR, x.header] as const; })(), 0);
    expect(r.left.length).toBe(0);
    const a = src.readSince(100);
    expect(a.fromTotal).toBe(100);
    expect(a.left[0]).toBe(1100);
    expect(a.toTotal).toBe(384);
    for (let b = 3; b < 8; b++) src.write(1000 + b * N);
    const late = src.readSince(0); // 1024 geschrieben, Ring 512, Schutz 128
    expect(late.lost).toBe(1024 - 384);
    expect(late.left[0]).toBe(1000 + 640);
  });
});

describe('I2/J2 · Take aus dem Tap', () => {
  it('erster Frame gemessen; Eins (hörbarer Frame inkl. PDC) liegt exakt auf Take-Index 0', () => {
    const pdc = 147;
    const firedDownbeat = 5000;
    const audible = firedDownbeat + pdc; // so meldet der Prozessor die Eins
    // Der Tap sitzt hinter der Master-Kette: Klick erscheint am hörbaren Frame.
    const src = ringSource(4096, (f) => (f === audible ? 1 : 0));
    let frame = 3 * N + 17 * N; // krummer Kontext-Start
    src.write(frame); frame += N;
    const rec = new FrameTakeRecorder(src);
    expect(rec.start()).toBe(true);
    const startExpected = frame;
    while (frame < 8000) { src.write(frame); frame += N; if (frame % (8 * N) === 0) rec.poll(); }
    const take = rec.finish()!;
    expect(take.startFrame).toBe(startExpected);
    expect(take.lost).toBe(0);
    const w = takeWindow({ takeStartFrame: take.startFrame, fromFrame: audible, toFrame: null, contextRate: 1000 })!;
    expect(take.channels[0][w.start]).toBe(1);
    expect(take.channels[0][w.start - 1]).toBe(0);
    // Punch [in, out): Länge exakt, Rate umgerechnet.
    expect(takeWindow({ takeStartFrame: 100, fromFrame: 300, toFrame: 700, contextRate: 1000, takeRate: 2000 })).toEqual({ start: 400, end: 1200 });
    // Eins vor Take-Start: Fenster beginnt beim Take, Ende bleibt absolut.
    expect(takeWindow({ takeStartFrame: 500, fromFrame: 300, toFrame: 700, contextRate: 1000 })).toEqual({ start: 0, end: 200 });
  });

  it('ohne Kontext-Frame kein Start; verpasste Frames werden als Stille eingefügt', () => {
    const { ringL, ringR, header } = makeRing(512);
    const noOffset: FrameTakeSource = {
      sampleRate: 1000, totalFrames: () => 0, contextOffset: () => captureContextOffset(header),
      readSince: (t) => readCaptureSince(ringL, ringR, header, t),
    };
    expect(new FrameTakeRecorder(noOffset).start()).toBe(false);
    const src = ringSource(512, () => 0.5);
    src.write(0);
    const rec = new FrameTakeRecorder(src);
    rec.start();
    for (let b = 1; b <= 8; b++) src.write(b * N); // 1024 Frames ohne Poll
    const t = rec.finish()!;
    expect(t.frames).toBe(8 * N);
    expect(t.lost).toBeGreaterThan(0);
    expect(t.channels[0][0]).toBe(0);
    expect(t.channels[0][t.frames - 1]).toBe(0.5);
  });
});

describe('J2 · Punch-out-Marke', () => {
  it('FrameMark löst genau einmal im Block mit dem Ziel-Frame aus', () => {
    const m = new FrameMark();
    expect(m.due(0, N)).toBe(false);
    m.arm(300);
    expect(m.due(128, N)).toBe(false);
    expect(m.due(256, N)).toBe(true);
    expect(m.firedFrame).toBe(300);
    expect(m.due(384, N)).toBe(false);
    m.arm(-1);
    expect(m.armed).toBe(false);
  });

  interface Proc { port: { onmessage: ((e: { data?: unknown }) => void) | null; postMessage: (m: Record<string, unknown>) => void }; process(i: Float32Array[][], o: Float32Array[][]): boolean }
  let Processor: (new () => Proc) | null = null;
  beforeAll(async () => {
    const g = globalThis as unknown as Record<string, unknown>;
    g.sampleRate = 48000; g.currentFrame = 0; g.currentTime = 0;
    g.AudioWorkletProcessor = class { port = { onmessage: null, postMessage: () => {} }; };
    g.registerProcessor = (name: string, ctor: new () => Proc) => { if (name === 'v2-sink-processor' || !Processor) Processor = ctor; };
    await import('../src/audio/worklets/v2SinkProcessor.ts');
  });

  it('v2SinkProcessor meldet den Punch-out einmal (vorallokiert), Abbruch meldet nichts', () => {
    const p = new Processor!();
    const msgs: Record<string, unknown>[] = [];
    const objs = new Set<unknown>();
    p.port.postMessage = (m) => { if (m.type === 'frame-mark') { msgs.push({ ...m }); objs.add(m); } };
    const g = globalThis as unknown as Record<string, number>;
    p.port.onmessage?.({ data: { type: 'frame-mark', markFrame: 1000 } });
    for (let b = 0; b < 20; b++) { g.currentFrame = b * N; p.process([], [[new Float32Array(N), new Float32Array(N)]]); }
    expect(msgs).toEqual([{ type: 'frame-mark', frame: 1000, reached: 896 }]);
    p.port.onmessage?.({ data: { type: 'frame-mark', markFrame: 3000 } });
    p.port.onmessage?.({ data: { type: 'frame-mark' } });
    p.port.onmessage?.({ data: { type: 'frame-mark', markFrame: 4000 } });
    for (let b = 20; b < 40; b++) { g.currentFrame = b * N; p.process([], [[new Float32Array(N), new Float32Array(N)]]); }
    expect(msgs.map((m) => m.frame)).toEqual([1000, 4000]);
    expect(objs.size).toBe(1);
  });
});

describe('J3 · letzte 16 Takte Eingaben als SMF', () => {
  const ev = (time: number, note: number): CaptureEvent => ({ time, kind: 'note-on', track: 'channel5', note, velocity: 0.8 });

  it('Fenster auf dem Transport-Raster (16 Takte bis zum Take-Ende), ohne Anker konstant', () => {
    // 120 BPM 4/4: Takt = 2 s; Takt 1 bei 10 s; Ende 60 s = Ende von Takt 25 → Takte 10–25, Start 28 s.
    expect(retroMidiWindow({ endSec: 60, bpm: 120, timeSignature: '4/4', transportStartSec: 10 })).toEqual({ startSec: 28, endSec: 60, startBar: 10 });
    // Mitten in Takt 26 → Takte 11–26.
    expect(retroMidiWindow({ endSec: 61, bpm: 120, timeSignature: '4/4', transportStartSec: 10 })).toEqual({ startSec: 30, endSec: 61, startBar: 11 });
    expect(retroMidiWindow({ endSec: 60, bpm: 120, timeSignature: '4/4' })).toEqual({ startSec: 28, endSec: 60, startBar: null });
    expect(retroMidiWindow({ endSec: 15, bpm: 120, timeSignature: '4/4', transportStartSec: 10 })!.startBar).toBe(1);
  });

  it('SMF enthält genau die Noten im Fenster', () => {
    const w = retroMidiWindow({ endSec: 60, bpm: 120, timeSignature: '4/4', transportStartSec: 10 })!;
    const { smf, notes } = buildRetroMidi({ events: [ev(27.9, 60), ev(30, 61), ev(59.5, 62), ev(61, 63)], window: w, bpm: 120, timeSignature: '4/4', transportStartSec: 10 });
    expect(notes).toBe(2);
    expect(String.fromCharCode(...smf.slice(0, 4))).toBe('MThd');
    const bytes = Array.from(smf);
    const noteOns = bytes.flatMap((b, i) => ((b & 0xf0) === 0x90 && bytes[i + 2] > 0 ? [bytes[i + 1]] : []));
    expect(noteOns).toEqual(expect.arrayContaining([61, 62]));
    expect(noteOns).not.toContain(60);
    expect(noteOns).not.toContain(63);
  });

  it('Server-Bibliothek nimmt .mid mit audio/midi an', () => {
    expect(audioMimeForExt('mid')).toBe('audio/midi');
  });
});
