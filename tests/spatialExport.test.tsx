// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const save = vi.hoisted(() => vi.fn());
vi.mock('../src/utils/userExport', () => ({ saveBlobToUserFile: save, WAV_FILE_TYPE: {} }));

import { SpatialRecorder, spatialRecorder, SPATIAL_RECORD_MAX_S } from '../src/audio/spatial/spatialRecorder';
import { SpatialExportPanel } from '../src/components/spatial/SpatialExportPanel';
import { startDemo } from '../src/core/spatial/v2/demoMotion';
import { interleave24, multichannelWavBlob } from '../src/core/spatial/v2/multichannelWav';
import { outputSpeakers, renderChannelIdTrack, renderMotionOffline, testNoise } from '../src/core/spatial/v2/offlineRender';
import { DEFAULT_ROOM_SETUP, type SpatialRoomSetup } from '../src/core/spatial/v2/roomSetup';
import { VSO_BLOCK, type VirtualSpatialOutputConsumer } from '../src/core/spatial/v2/virtualSpatialOutput';

const room = (p: Partial<SpatialRoomSetup> = {}): SpatialRoomSetup => ({ ...DEFAULT_ROOM_SETUP, ...p });
const energy = (x: Float32Array) => x.reduce((s, v) => s + v * v, 0);
afterEach(() => { cleanup(); save.mockReset(); spatialRecorder.detach(); });

/** Unabhängiger WAV-Leser (nur Chunk-Grenzen). */
async function parse(blob: Blob) {
  const b = Buffer.from(await blob.arrayBuffer());
  expect(b.readUInt32LE(4)).toBe(b.length - 8);
  const chunks: Record<string, Buffer> = {};
  for (let o = 12; o < b.length;) { const n = b.readUInt32LE(o + 4); chunks[b.toString('latin1', o, o + 4)] = b.subarray(o + 8, o + 8 + n); o += 8 + n + (n & 1); }
  return chunks;
}

describe('spatialMONK: Mehrkanal-WAV mit ADM', () => {
  it('32+2 Kanäle: Kopf, Zuordnung und Samples stimmen', async () => {
    const speakers = outputSpeakers(room({ satellites: 32, subs: 2 }));
    expect(speakers).toHaveLength(34);
    const pcm = speakers.map((_, c) => Float32Array.from([(c + 1) / 100, -(c + 1) / 100, c === 0 ? NaN : 2]));
    const w = await parse(multichannelWavBlob([interleave24(pcm)], speakers, 48000));
    expect([w['fmt '].readUInt16LE(0), w['fmt '].readUInt16LE(2), w['fmt '].readUInt32LE(4), w['fmt '].readUInt16LE(12), w['fmt '].readUInt16LE(14)])
      .toEqual([0xfffe, 34, 48000, 102, 24]);
    expect(w['data'].length).toBe(3 * 34 * 3);
    for (const c of [0, 17, 33]) {
      expect(w['data'].readIntLE(c * 3, 3) / 0x800000).toBeCloseTo((c + 1) / 100, 6);
      expect(w['data'].readIntLE(102 + c * 3, 3) / 0x800000).toBeCloseTo(-(c + 1) / 100, 6);
      expect(w['data'].readIntLE(204 + c * 3, 3)).toBe(c === 0 ? 0 : 0x7fffff);
    }
    expect(w.chna.length).toBe(4 + 34 * 40);
    const doc = new DOMParser().parseFromString(w.axml.toString('utf8'), 'text/xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    // Jede Kennung aus `chna` gibt es im XML, auch hinter 0x100F (Hex, nicht dezimal).
    for (let i = 0; i < 34; i++) {
      const e = w.chna.subarray(4 + i * 40, 44 + i * 40);
      expect(e.readUInt16LE(0)).toBe(i + 1);
      const uid = doc.querySelector(`audioTrackUID[UID="${e.toString('latin1', 2, 14)}"]`)!;
      expect(uid.querySelector('audioTrackFormatIDRef')!.textContent).toBe(e.toString('latin1', 14, 28));
      expect(doc.querySelector(`audioTrackFormat[audioTrackFormatID="${e.toString('latin1', 14, 28)}"]`)).not.toBeNull();
      expect(e.toString('latin1', 28, 39)).toBe('AP_00011001');
    }
    // ADM zählt links positiv: ein Lautsprecher rechts hat einen negativen Winkel.
    const right = speakers.findIndex((s) => s.azimuthDeg > 45 && s.azimuthDeg < 135);
    const az = Number(doc.querySelectorAll('audioChannelFormat')[right].querySelector('position[coordinate="azimuth"]')!.textContent);
    expect(az).toBeCloseTo(-speakers[right].azimuthDeg, 2);
  });

  it('Kanal-ID: jeder Kanal ist für sich hörbar, in Reihenfolge und nie zwei zugleich', () => {
    const speakers = outputSpeakers(room({ satellites: 12, subs: 1 }));
    const file = renderChannelIdTrack(speakers);
    let last = -1;
    for (const ch of file) {
      const first = ch.findIndex((x) => x !== 0);
      expect(first).toBeGreaterThan(last); last = first;
      expect(ch.reduce((m, x) => Math.max(m, Math.abs(x)), 0)).toBeLessThan(0.1001);
    }
    for (let i = 0; i < file[0].length; i += 7) expect(file.filter((ch) => ch[i] !== 0).length).toBeLessThanOrEqual(1);
  });

  it('Bewegung: gleiche Rechnung liefert bitgleiche Dateien und wandert durch den Raum', () => {
    const r = room({ satellites: 16 }), src = testNoise(96000);
    const motion = startDemo('circle', 'channel1', 0, { periodSec: 2 });
    const hash = (f: Float32Array[]) => createHash('sha256').update(interleave24(f)).digest('hex');
    const a = renderMotionOffline(r, motion, src);
    expect(hash(a)).toBe(hash(renderMotionOffline(r, motion, src)));
    const speakers = outputSpeakers(r);
    const loudest = (from: number) => speakers[a.map((c) => energy(c.subarray(from, from + 4800))).reduce((m, e, i, all) => (e > all[m] ? i : m), 0)].azimuthDeg;
    expect([loudest(0) % 360 < 30 || loudest(0) > 330, Math.abs(loudest(21600) - 90) < 30, Math.abs(loudest(45600) - 180) < 30]).toEqual([true, true, true]);
    // Constant Power: die Summe der Kanalenergien entspricht der Quelle.
    expect(a.reduce((s, c) => s + energy(c), 0) / energy(src)).toBeCloseTo(1, 2);
  });

  it('Export achtet auf Zuordnung und Stummschaltung des Raums', () => {
    const base = room({ satellites: 12 });
    const ids = ['front-2', 'front-1'];
    const r = room({ satellites: 12, deviceMap: { [ids[0]]: 4 }, muted: {} });
    expect(outputSpeakers(r)[4].azimuthDeg).toBeCloseTo(0);
    const f = renderMotionOffline(r, startDemo('front', 'channel1', 0), testNoise(4800));
    expect(f.every((c, i) => (energy(c) > 0) === (i === 4))).toBe(true);
    const muted = renderMotionOffline({ ...base, muted: { [ids[0]]: true } }, startDemo('front', 'channel1', 0), testNoise(48000));
    expect(muted.reduce((s, c) => s + energy(c.subarray(9600)), 0)).toBe(0);
  });
});

describe('spatialMONK: Mitschnitt', () => {
  const source = () => { let push: VirtualSpatialOutputConsumer = () => {}; let open = 0;
    return { get open() { return open; }, push: (sequence: number, v: number, n = 12) => push({ sequence, endFrame: 0, channels: Array.from({ length: n }, () => new Float32Array(VSO_BLOCK).fill(v)) }),
      subscribeVirtualOutput: (c: VirtualSpatialOutputConsumer) => { push = c; open++; return () => { push = () => {}; open--; }; } }; };
  const speakers = outputSpeakers(room({ satellites: 12 }));

  it('verpasste Blöcke werden als Stille eingesetzt und gezählt', () => {
    const r = new SpatialRecorder(), s = source();
    r.start(speakers); expect(r.getState().recording).toBe(false);
    r.attach(s, 48000); r.start(speakers);
    s.push(10, 0.5); s.push(13, 0.25); r.stop();
    const { result } = r.getState();
    expect([result!.missingBlocks, result!.seconds]).toEqual([2, 4 * VSO_BLOCK / 48000]);
    const pcm = Buffer.concat(result!.chunks);
    const at = (block: number) => pcm.readIntLE(block * VSO_BLOCK * 36, 3) / 0x800000;
    expect([at(0), at(1), at(2), at(3)]).toEqual([0.5, 0, 0, 0.25]);
    expect(s.open).toBe(0);
  });
  it('hört nach der Höchstdauer von selbst auf und behält das Aufgenommene beim Abbau', () => {
    const r = new SpatialRecorder(), s = source();
    r.attach(s, 8000); r.start(speakers);
    for (let i = 0; i < 8000 && r.getState().recording; i++) s.push(i, 0);
    expect(r.getState().result!.seconds).toBeCloseTo(SPATIAL_RECORD_MAX_S, 1);
    r.start(speakers); s.push(0, 0.1); r.detach();
    expect(r.getState()).toMatchObject({ ready: false, recording: false });
    expect(r.getState().result!.seconds).toBeGreaterThan(0);
    // Anderer Aufbau mitten in der Aufnahme: Ende statt falscher Kanäle.
    r.attach(s, 8000); r.start(speakers); s.push(0, 0.1); s.push(1, 0.1, 16);
    expect(r.getState().recording).toBe(false);
  });
  it('Bedienung: Mitschnitt nur mit laufendem Ausgang, danach als Datei speichern', async () => {
    save.mockResolvedValue('downloaded');
    render(<SpatialExportPanel room={room({ satellites: 12 })}/>);
    const button = (name: RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
    expect(button(/^MITSCHNITT$/).disabled).toBe(true);
    const s = source();
    React.act(() => spatialRecorder.attach(s, 48000));
    fireEvent.click(button(/^MITSCHNITT$/));
    React.act(() => s.push(0, 0.5));
    fireEvent.click(button(/^STOPP/));
    fireEvent.click(button(/SPEICHERN/));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0][1]).toMatch(/^spatialmonk-mitschnitt-12ch-.*\.wav$/);
    await waitFor(() => expect(screen.queryByRole('button', { name: /SPEICHERN/ })).toBeNull());
    fireEvent.click(button(/KANAL-ID/));
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
  });
});
