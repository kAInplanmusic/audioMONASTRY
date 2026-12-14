import { describe, expect, it } from 'vitest';
import { STEM_CAPTURE_STATE, StemCaptureRing } from '../src/core/capture/stemCaptureRing';
import { buildStemExport, stemChannelName, stemWavFormat } from '../src/core/capture/stemExport';

const block = (v: number, n = 128): Float32Array[] => [new Float32Array(n).fill(v), new Float32Array(n).fill(-v)];

/** Simuliert den Worklet-Schreibweg: alle Kanäle je Quantum an denselben Offset. */
function renderQuanta(ring: StemCaptureRing, startFrame: number, quanta: number, value: (c: number, q: number) => number) {
  for (let q = 0; q < quanta; q++) {
    const at = ring.beginBlock(startFrame + q * 128, 128);
    for (let c = 0; c < ring.channelCount; c++) ring.writeChannel(c, at, block(value(c, q)), 128);
    ring.commitBlock(at, 128);
  }
}

describe('J5 Stem-Capture-Ring', () => {
  it('richtet alle Kanäle sampleguenau aus (gleiche Länge, gemeinsamer Startframe)', () => {
    const ring = StemCaptureRing.create(8, 48000);
    renderQuanta(ring, 9600, 10, (c, q) => (c + 1) * 0.01 + q * 0.001);
    ring.stop();
    const d = ring.read();
    expect(d.startFrame).toBe(9600);
    expect(d.frames).toBe(1280);
    for (let c = 0; c < 8; c++) {
      expect(d.channels[c][0].length).toBe(1280);
      expect(d.channels[c][1].length).toBe(1280);
      // Block 3 liegt bei allen Kanälen am selben Index.
      expect(d.channels[c][0][3 * 128]).toBeCloseTo((c + 1) * 0.01 + 0.003, 6);
      expect(d.channels[c][1][3 * 128]).toBeCloseTo(-((c + 1) * 0.01 + 0.003), 6);
    }
  });

  it('schreibt nichts, wenn nicht scharf (gestoppt) und hält bei voller Kapazität an', () => {
    const ring = StemCaptureRing.create(2, 256);
    ring.stop();
    expect(ring.beginBlock(0, 128)).toBe(-1);
    expect(ring.read().frames).toBe(0);

    const full = StemCaptureRing.create(2, 256);
    renderQuanta(full, 0, 3, () => 0.5);
    expect(full.state).toBe(STEM_CAPTURE_STATE.FULL);
    expect(full.read().frames).toBe(256);
    expect(full.read().full).toBe(true);
  });

  it('mono-Block landet auf beiden Seiten, NaN wird zu 0', () => {
    const ring = StemCaptureRing.create(1, 128);
    const at = ring.beginBlock(0, 4);
    ring.writeChannel(0, at, [Float32Array.of(0.1, NaN, 0.3, 0.4)], 4);
    ring.commitBlock(at, 4);
    const [[l, r]] = ring.read().channels;
    expect(Array.from(l)).toEqual(Array.from(r));
    expect(l[1]).toBe(0);
  });
});

describe('J5 Stem-Export', () => {
  const capture = () => {
    const ring = StemCaptureRing.create(8, 4096);
    // Kanal 2 und 6 still → werden weggelassen.
    renderQuanta(ring, 256, 4, (c) => (c === 1 || c === 5 ? 0 : 0.25));
    ring.stop();
    return { ...ring.read(), sampleRate: 96000 };
  };

  it('nur der Halter exportiert', () => {
    expect(buildStemExport({ data: capture(), format: 'pcm24', isHolder: false })).toBeNull();
    expect(buildStemExport({ data: capture(), format: 'pcm24', isHolder: true })).not.toBeNull();
  });

  it('Kanalnamen, Metadaten und gemeinsamer Start im Manifest', () => {
    const r = buildStemExport({ data: capture(), format: 'float32', isHolder: true, bpm: 128, timeSignature: [7, 8], baseName: 'set' })!;
    const m = r.pkg.manifest;
    expect(m.channels.map((c) => c.name)).toEqual([1, 3, 4, 5, 7, 8].map((n) => stemChannelName(n - 1)));
    expect(m.channels[0].name).toBe('Kanal 1 - dropMONK');
    expect(m.startFrame).toBe(256);
    expect(m.frames).toBe(512);
    expect(m.sampleRate).toBe(96000);
    expect(m.bpm).toBe(128);
    expect(m.timeSignature).toEqual([7, 8]);
    expect(r.pkg.files).toHaveLength(8); // 6 Stems + JSON + MIDI (Tempo-Spur)
    expect(r.pkg.aligned.every((s) => s.every((c) => c.length === 512))).toBe(true);
  });

  it('Formatwahl folgt record.exportFormat; FLAC → 24-Bit-WAV ausgewiesen', async () => {
    expect(stemWavFormat('pcm16')).toEqual({ format: 'pcm16', substituted: false });
    expect(stemWavFormat('flac')).toEqual({ format: 'pcm24', substituted: true });
    const sizes: Record<string, number> = {};
    for (const f of ['pcm16', 'pcm24', 'float32', 'flac'] as const) {
      const r = buildStemExport({ data: capture(), format: f, isHolder: true })!;
      expect(r.pkg.manifest.sampleFormat).toBe(f === 'flac' ? 'pcm24' : f);
      expect(r.flacOnDownload).toBe(f === 'flac');
      sizes[f] = r.pkg.files[0].blob.size;
    }
    expect(sizes.pcm16).toBeLessThan(sizes.pcm24);
    expect(sizes.pcm24).toBeLessThan(sizes.float32);
    expect(sizes.flac).toBe(sizes.pcm24);
  });

  it('nichts aufgenommen oder alles still → kein Paket', () => {
    const ring = StemCaptureRing.create(8, 1024);
    ring.stop();
    expect(buildStemExport({ data: { ...ring.read(), sampleRate: 48000 }, format: 'pcm24', isHolder: true })).toBeNull();
    const silent = StemCaptureRing.create(8, 1024);
    renderQuanta(silent, 0, 2, () => 0);
    expect(buildStemExport({ data: { ...silent.read(), sampleRate: 48000 }, format: 'pcm24', isHolder: true })).toBeNull();
  });
});
