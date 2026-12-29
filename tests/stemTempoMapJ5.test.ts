/**
 * TODO J5 Rest: Stem-Paket übernimmt die Projekt-Tempo-Map (Tempowechsel mitten
 * im Take, 6/8) in SMF und Manifest; leere Map bleibt bytegleich.
 */
import { describe, expect, it } from 'vitest';
import { audibleSequenceEvents, buildStemExport } from '../src/core/capture/stemExport';
import { buildSmf } from '../src/utils/smfWriter';
import { secondsToTicks, tempoSegmentsFromTimes } from '../src/core/audio/live/meter';

type Ev = { tick: number; bytes: number[] };
function parseTracks(smf: Uint8Array): Ev[][] {
  const out: Ev[][] = [];
  let o = 14;
  while (o < smf.length) {
    const len = (smf[o + 4] << 24) | (smf[o + 5] << 16) | (smf[o + 6] << 8) | smf[o + 7];
    const end = o + 8 + len;
    let p = o + 8;
    let tick = 0;
    const evs: Ev[] = [];
    while (p < end) {
      let d = 0;
      for (;;) { const b = smf[p++]; d = (d << 7) | (b & 0x7f); if (!(b & 0x80)) break; }
      tick += d;
      const st = smf[p];
      let n: number;
      if (st === 0xff) n = 3 + smf[p + 2];
      else n = (st & 0xf0) === 0xc0 || (st & 0xf0) === 0xd0 ? 2 : 3;
      evs.push({ tick, bytes: Array.from(smf.subarray(p, p + n)) });
      p += n;
    }
    out.push(evs);
    o = end;
  }
  return out;
}
const metas = (t: Ev[], type: number) => t.filter((e) => e.bytes[0] === 0xff && e.bytes[1] === type);

const SR = 48000;
function take(map: { bar: number; bpm: number; timeSig: string }[], events = [] as { time: number; kind: 'note-on'; track: 'channel1'; note: number; velocity: number }[]) {
  // Takt 1 bei 0 s, Take beginnt bei 1 s (mitten in Takt 1), 10 s lang.
  const frames = 10 * SR;
  const ch: [Float32Array, Float32Array] = [new Float32Array(frames).fill(0.1), new Float32Array(frames).fill(0.1)];
  return buildStemExport({
    data: { startFrame: SR, frames, channels: [ch], sampleRate: SR, full: false }, format: 'pcm24', isHolder: true,
    bpm: 120, timeSignature: [4, 4], baseName: 'T', events, tempoMap: map as never, transportStartSec: 0,
  })!;
}
const midi = async (r: ReturnType<typeof take>) => new Uint8Array(await r.pkg.files.find((f) => f.fileName === 'T.mid')!.blob.arrayBuffer());

describe('J5 Tempo-Map im Stem-Paket', () => {
  it('Tempowechsel mitten im Take auf 6/8: Meta-Events an der richtigen Tick-Position', async () => {
    // Takt 3 beginnt nach 2 Takten 4/4 bei 120 BPM = 4 s → 3 s nach Take-Start.
    const r = take([{ bar: 3, bpm: 90, timeSig: '6/8' }], [
      { time: 2, kind: 'note-on' as const, track: 'channel1' as const, note: 60, velocity: 1 }, // 1 s nach Start, 120 BPM
      { time: 6, kind: 'note-on' as const, track: 'channel1' as const, note: 62, velocity: 1 }, // 2 s nach dem Wechsel, 90 BPM
    ]);
    const [tempo, track] = parseTracks(await midi(r));
    const sets = metas(tempo, 0x51);
    expect(sets.map((e) => e.tick)).toEqual([0, 2880]);
    expect(sets.map((e) => (e.bytes[3] << 16) | (e.bytes[4] << 8) | e.bytes[5])).toEqual([500000, 666667]);
    const sigs = metas(tempo, 0x58);
    expect(sigs.map((e) => [e.tick, ...e.bytes.slice(3)])).toEqual([[0, 4, 2, 24, 8], [2880, 6, 3, 36, 8]]);
    // Note bei 1 s → 960; Note bei 5 s nach Start = 2880 + 2 s · 720 Ticks/s.
    expect(track.filter((e) => (e.bytes[0] & 0xf0) === 0x90).map((e) => e.tick)).toEqual([960, 4320]);
    // Manifest: Wechsel als Frame relativ zum Take, Projekt-Map unverändert.
    expect(r.pkg.manifest.tempoMap).toEqual([
      { frame: 0, bpm: 120, timeSignature: [4, 4] },
      { frame: 3 * SR, bpm: 90, timeSignature: [6, 8] },
    ]);
    expect(r.pkg.manifest.projectTempoMap).toEqual([{ bar: 3, bpm: 90, timeSig: '6/8' }]);
  });

  it('6/8-Takte: Folgewechsel liegt nach ganzen 6/8-Takten (3 Viertel je Takt)', () => {
    const r = take([{ bar: 2, bpm: 120, timeSig: '6/8' }, { bar: 4, bpm: 60, timeSig: '4/4' }]);
    // Takt 2 bei 2 s; zwei 6/8-Takte bei 120 BPM = 3 s → Takt 4 bei 5 s → 4 s nach Start.
    expect(r.pkg.manifest.tempoMap.map((t) => t.frame)).toEqual([0, 1 * SR, 4 * SR]);
  });

  it('gemeinsame Rechnung: Ticks über secondsToSixteenth', () => {
    const segs = tempoSegmentsFromTimes([{ time: 0, bpm: 120, timeSignature: [4, 4] }, { time: 3, bpm: 90, timeSignature: [6, 8] }]);
    expect(secondsToTicks(3, segs, 480)).toBe(2880);
    expect(secondsToTicks(5, segs, 480)).toBe(4320);
  });

  it('leere Tempo-Map: SMF bytegleich zum bisherigen Verhalten, Manifest ein Eintrag', async () => {
    const ev = [{ time: 2, kind: 'note-on' as const, track: 'channel1' as const, note: 60, velocity: 1 }];
    const r = take([], ev);
    const ref = buildSmf({ bpm: 120, timeSignature: [4, 4], events: [{ time: 1, track: 'channel1', note: 60, velocity: 1, drum: false }], endTime: 10 });
    expect(await midi(r)).toEqual(ref);
    expect(r.pkg.manifest.tempoMap).toEqual([{ frame: 0, bpm: 120, timeSignature: [4, 4] }]);
    expect(r.pkg.manifest.projectTempoMap).toBeUndefined();
  });
});

describe('J5 Steps stummer Kanäle', () => {
  it('Fader auf null: der Step fehlt im MIDI; hörbare, fremde und live gespielte bleiben', () => {
    const frames = 2 * SR;
    const loud = new Float32Array(frames).fill(0.1, SR); // erst ab 1 s offen
    const mute = new Float32Array(frames);
    const data = { startFrame: SR, frames, sampleRate: SR, full: false, sourceChannels: [0, 2], channels: [[loud, loud], [mute, mute]] as [Float32Array, Float32Array][] };
    const step = (time: number, ch: number) => ({ time, kind: 'sequence' as const, track: `channel${ch}` as never, note: 60, velocity: 0.8, drum: false });
    const live = { time: 1.1, kind: 'note-on' as const, track: 'channel3' as const, note: 60, velocity: 1 };
    const kept = audibleSequenceEvents([step(1.1, 1), step(2.2, 1), step(2.2, 3), step(1.1, 2), live], data);
    expect(kept).toEqual([step(2.2, 1), step(1.1, 2), live]);
    // Eine Schlagzeugstimme von Kanal 1 klingt auf Kanal 3, und der ist stumm.
    expect(audibleSequenceEvents([{ ...step(2.2, 1), output: 'channel3' }], data)).toEqual([]);
  });
});
