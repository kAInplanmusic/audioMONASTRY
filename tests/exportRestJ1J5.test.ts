/**
 * TODO J1/J5 Rest: Bounce-Export folgt `record.exportFormat`, Stem-FLAC über die
 * Server-Route, Ring nur für aktive Kanäle, MIDI/Tempo-Map, ZIP („stored“).
 */
import { describe, expect, it, vi } from 'vitest';
import { encodeRecordExport, RECORD_FLAC_ENDPOINT } from '../src/utils/recordingDownload';
import { StemCaptureRing, stemArmChannels } from '../src/core/capture/stemCaptureRing';
import { buildStemExport, stemDownloadFiles, stemMidiEvents } from '../src/core/capture/stemExport';
import { buildSmf, SMF_PPQ } from '../src/utils/smfWriter';
import { buildStoreZip, crc32 } from '../src/utils/storeZip';
import { stemPackageZip } from '../src/utils/stemPackage';
import { EventCaptureLog } from '../src/core/capture/eventCaptureLog';

const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
const u16 = (a: Uint8Array, o: number) => a[o] | (a[o + 1] << 8);
const u32le = (a: Uint8Array, o: number) => (a[o] | (a[o + 1] << 8) | (a[o + 2] << 16) | (a[o + 3] << 24)) >>> 0;
const tag = (a: Uint8Array, o: number) => String.fromCharCode(a[o], a[o + 1], a[o + 2], a[o + 3]);

function flacServer() {
  const calls: { url: string; body: Blob }[] = [];
  const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body as Blob });
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), { status: 200 });
  });
  return { calls, fetchFn };
}

describe('J1 Bounce-Export im Recorder-Format', () => {
  const ch = [new Float32Array(64).fill(0.25), new Float32Array(64).fill(-0.25)];
  it.each([['pcm16', 16, 1], ['pcm24', 24, 1], ['float32', 32, 3]] as const)('%s → WAV %i Bit', async (fmt, bits, fmtTag) => {
    const { fetchFn } = flacServer();
    const r = await encodeRecordExport(ch, 48000, fmt, 'Chain_Bounce_x', fetchFn);
    const b = await bytes(r.blob);
    expect(r.fileName).toBe('Chain_Bounce_x.wav');
    expect(tag(b, 0)).toBe('RIFF');
    expect(u16(b, 20)).toBe(fmtTag);
    expect(u16(b, 34)).toBe(bits);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('flac → 24-Bit-WAV an POST /api/record/export-flac', async () => {
    const { calls, fetchFn } = flacServer();
    const r = await encodeRecordExport(ch, 48000, 'flac', 'Chain_Bounce_x', fetchFn);
    expect(r.fileName).toBe('Chain_Bounce_x.flac');
    expect(r.blob.type).toBe('audio/flac');
    expect(calls[0].url.startsWith(RECORD_FLAC_ENDPOINT)).toBe(true);
    expect(u16(await bytes(calls[0].body), 34)).toBe(24);
  });
  it('Serverfehler wird gemeldet, nicht still als WAV ersetzt', async () => {
    const fetchFn = vi.fn(async () => new Response('x', { status: 500 }));
    await expect(encodeRecordExport(ch, 48000, 'flac', 'b', fetchFn)).rejects.toThrow(/FLAC/);
  });
});

describe('J5 Ring nur für aktive Kanäle', () => {
  it('stemArmChannels: sortiert, eindeutig, Rückfall auf alle', () => {
    expect(stemArmChannels([4, 0, 4, 9, -1], 8)).toEqual([0, 4]);
    expect(stemArmChannels([], 8)).toHaveLength(8);
    expect(stemArmChannels(undefined, 8)).toHaveLength(8);
  });
  it('legt Speicher nur für aktive Kanäle an und meldet die Zuordnung', () => {
    const two = StemCaptureRing.create(2, 1024, [2, 5]);
    const eight = StemCaptureRing.create(8, 1024);
    expect(two.buffer.byteLength).toBeLessThan(eight.buffer.byteLength / 3);
    expect(two.sourceIndexOf(0)).toBe(2);
    expect(two.sourceIndexOf(1)).toBe(5);
    const at = two.beginBlock(100, 4);
    two.writeChannel(1, at, [new Float32Array(4).fill(0.5)], 4);
    two.commitBlock(at, 4);
    two.stop();
    const d = two.read();
    expect(d.sourceChannels).toEqual([2, 5]);
    // Worklet-Sicht auf denselben Puffer sieht dieselbe Zuordnung.
    expect(new StemCaptureRing(two.buffer).sourceIndexOf(1)).toBe(5);
    const r = buildStemExport({ data: { ...d, sampleRate: 48000, full: false }, format: 'pcm24', isHolder: true, bpm: 120 });
    expect(r?.pkg.manifest.channels.map((c) => c.name)).toEqual([expect.stringMatching(/^Kanal 6/)]);
  });
  it('ungültige Zuordnung wird abgelehnt', () => {
    expect(() => StemCaptureRing.create(2, 16, [1])).toThrow(RangeError);
  });
});

describe('J5 MIDI + Tempo-Map', () => {
  it('SMF Typ 1: Tempo-Spur (Tempo + Taktart) und eine Spur je Kanal', () => {
    const smf = buildSmf({ bpm: 125, timeSignature: [3, 4], events: [
      { time: 0, track: 'channel5', note: 60, velocity: 1 },
      { time: 0.48, track: 'channel1', note: -1, velocity: 0.5, drum: true },
    ] });
    expect(tag(smf, 0)).toBe('MThd');
    expect((smf[8] << 8) | smf[9]).toBe(1);
    expect((smf[10] << 8) | smf[11]).toBe(3);
    expect((smf[12] << 8) | smf[13]).toBe(SMF_PPQ);
    const hex = Buffer.from(smf).toString('hex');
    expect(hex).toContain('ff5103' + (480000).toString(16).padStart(6, '0'));
    expect(hex).toContain('ff580403');
    expect(hex).toContain('903c7f'); // Note 60, Kanal 1
    expect(hex).toContain('992440'); // Drum 36, Kanal 10
  });
  it('nur Tempo-Spur ohne Eingaben', () => {
    const smf = buildSmf({ bpm: 120 });
    expect((smf[10] << 8) | smf[11]).toBe(1);
  });
  it('Capture-Events im Aufnahmefenster, relativ zum Start', () => {
    const log = new EventCaptureLog(16);
    log.record(0.5, 'note-on', 'channel5', 60, 1);
    log.record(2.0, 'note-on', 'channel5', 62, 1);
    log.record(9.0, 'note-on', 'channel5', 64, 1);
    const ev = stemMidiEvents(log.eventsBetween(1, 5), 1, 5);
    expect(ev).toEqual([{ time: 1, track: 'channel5', note: 62, velocity: 1, drum: false }]);
  });
  it('Paket enthält .mid und Tempo-Map im Manifest', async () => {
    const ch: [Float32Array, Float32Array] = [new Float32Array(480).fill(0.1), new Float32Array(480).fill(0.1)];
    const r = buildStemExport({
      data: { startFrame: 48000, frames: 480, channels: [ch], sampleRate: 48000, full: false }, format: 'pcm24', isHolder: true,
      bpm: 128, timeSignature: [4, 4], baseName: 'S',
      events: [{ time: 1.001, kind: 'note-on', track: 'channel1', note: 60, velocity: 1 }, { time: 5, kind: 'note-on', track: 'channel1', note: 61, velocity: 1 }],
    })!;
    expect(r.midiNotes).toBe(1);
    expect(r.pkg.files.map((f) => f.fileName)).toContain('S.mid');
    expect(r.pkg.manifest.tempoMap).toEqual([{ frame: 0, bpm: 128, timeSignature: [4, 4] }]);
    const json = JSON.parse(await r.pkg.files.find((f) => f.fileName === 'S.json')!.blob.text());
    expect(json.tempoMap[0].bpm).toBe(128);
  });
});

describe('J5 Stem-FLAC und ZIP', () => {
  const pkg = () => buildStemExport({
    data: { startFrame: 0, frames: 128, channels: [[new Float32Array(128).fill(0.2), new Float32Array(128).fill(0.2)]], sampleRate: 48000, full: false },
    format: 'flac', isHolder: true, bpm: 120, baseName: 'P',
  })!;
  it('FLAC: Bibliothek/Paket bleibt 24-Bit-WAV, Download kodiert über die Server-Route', async () => {
    const r = pkg();
    expect(r.flacOnDownload).toBe(true);
    const { calls, fetchFn } = flacServer();
    const files = await stemDownloadFiles(r.pkg, 'flac', fetchFn);
    expect(calls).toHaveLength(1);
    expect(calls[0].url.startsWith(RECORD_FLAC_ENDPOINT)).toBe(true);
    const names = files.map((f) => f.fileName);
    expect(names).toContain('P.json');
    expect(names).toContain('P.mid');
    expect(names.filter((n) => n.endsWith('.flac'))).toHaveLength(1);
    expect(files.some((f) => f.fileName.endsWith('.wav'))).toBe(false);
  });
  it('anderes Format: keine Serveranfrage', async () => {
    const { fetchFn } = flacServer();
    const r = buildStemExport({
      data: { startFrame: 0, frames: 4, channels: [[Float32Array.of(0.1, 0.1, 0.1, 0.1), Float32Array.of(0.1, 0.1, 0.1, 0.1)]], sampleRate: 48000, full: false },
      format: 'pcm16', isHolder: true,
    })!;
    expect(await stemDownloadFiles(r.pkg, 'pcm16', fetchFn)).toBe(r.pkg.files);
    expect(fetchFn).not.toHaveBeenCalled();
  });
  it('crc32 Referenzwert', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
  it('ZIP („stored“): lokale Köpfe, Zentralverzeichnis, Daten unverändert', async () => {
    const zip = buildStoreZip([{ name: 'a.txt', data: new TextEncoder().encode('hallo') }, { name: 'b.bin', data: Uint8Array.of(1, 2, 3) }]);
    expect(u32le(zip, 0)).toBe(0x04034b50);
    expect(u16(zip, 8)).toBe(0);
    expect(new TextDecoder().decode(zip.subarray(35, 40))).toBe('hallo');
    const eocd = zip.length - 22;
    expect(u32le(zip, eocd)).toBe(0x06054b50);
    expect(u16(zip, eocd + 10)).toBe(2);
    const cdOff = u32le(zip, eocd + 16);
    expect(u32le(zip, cdOff)).toBe(0x02014b50);
    expect(u32le(zip, cdOff + 16)).toBe(crc32(new TextEncoder().encode('hallo')));
    const z = await bytes(await stemPackageZip(pkg().pkg.files));
    expect(u16(z, z.length - 22 + 10)).toBe(3);
  });
});
