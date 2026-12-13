import { describe, expect, it } from 'vitest';
import { encodeWav, quantizeDithered, tpdfDitherLsb } from '../src/utils/wavEncode';
import { alignStems, buildStemPackage, downloadStemPackage } from '../src/utils/stemPackage';

function rng(seed = 1): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function bytes(b: Blob): Promise<DataView> {
  return new DataView(await b.arrayBuffer());
}
const tag = (v: DataView, o: number) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

describe('TPDF-Dither', () => {
  it('Dreiecksverteilung in (−1, +1) LSB mit Mittelwert ~0', () => {
    const r = rng(7);
    const n = 200000;
    let sum = 0;
    let sq = 0;
    let center = 0;
    for (let i = 0; i < n; i++) {
      const d = tpdfDitherLsb(r);
      expect(d).toBeGreaterThan(-1);
      expect(d).toBeLessThan(1);
      sum += d;
      sq += d * d;
      if (Math.abs(d) < 0.5) center++;
    }
    expect(Math.abs(sum / n)).toBeLessThan(0.01);
    // Varianz der Dreiecksverteilung auf (−1,1): 1/6.
    expect(sq / n).toBeCloseTo(1 / 6, 2);
    // Dreieck: P(|d|<0.5) = 0.75 (Gleichverteilung wäre 0.5).
    expect(center / n).toBeCloseTo(0.75, 2);
  });

  it('Stille → Werte nur in {−1, 0, +1} LSB, Mittel ~0 (16 und 24 Bit)', () => {
    for (const bits of [16, 24] as const) {
      const r = rng(3);
      let sum = 0;
      for (let i = 0; i < 50000; i++) {
        const q = quantizeDithered(0, bits, r);
        expect([-1, 0, 1]).toContain(q);
        sum += q;
      }
      expect(Math.abs(sum / 50000)).toBeLessThan(0.02);
    }
  });

  it('ohne Dither exakt gerundet, Vollaussteuerung begrenzt, NaN → 0', () => {
    expect(quantizeDithered(0.5, 16, rng(), false)).toBe(16384);
    expect(quantizeDithered(1, 16, rng(), false)).toBe(32767);
    expect(quantizeDithered(-1, 24, rng(), false)).toBe(-8388608);
    expect(quantizeDithered(Number.NaN, 24, rng(), false)).toBe(0);
  });

  it('mittelt einen Gleichanteil unter 1 LSB korrekt (Dither entkorreliert)', () => {
    const r = rng(11);
    const target = 0.3 / 0x8000; // 0,3 LSB
    let sum = 0;
    for (let i = 0; i < 100000; i++) sum += quantizeDithered(target, 16, r);
    expect(sum / 100000).toBeCloseTo(0.3, 1);
  });
});

describe('WAV-Header und Daten', () => {
  const L = new Float32Array([0, 0.5, -0.25, 1]);
  const R = new Float32Array([0.1, -0.1, 0.123456789, -1]);

  it.each([
    ['pcm16', 1, 16, 44],
    ['pcm24', 1, 24, 44],
    ['float32', 3, 32, 58],
  ] as const)('%s Stereo 96 kHz', async (format, formatTag, bits, dataOffset) => {
    const v = await bytes(encodeWav([L, R], 96000, { format, random: rng() }));
    const bps = bits / 8;
    expect(tag(v, 0)).toBe('RIFF');
    expect(tag(v, 8)).toBe('WAVE');
    expect(tag(v, 12)).toBe('fmt ');
    expect(v.getUint16(20, true)).toBe(formatTag);
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(96000);
    expect(v.getUint32(28, true)).toBe(96000 * 2 * bps);
    expect(v.getUint16(32, true)).toBe(2 * bps);
    expect(v.getUint16(34, true)).toBe(bits);
    expect(tag(v, dataOffset - 8)).toBe('data');
    expect(v.getUint32(dataOffset - 4, true)).toBe(4 * 2 * bps);
    expect(v.byteLength).toBe(dataOffset + 4 * 2 * bps);
    expect(v.getUint32(4, true)).toBe(v.byteLength - 8);
    if (format === 'float32') {
      expect(tag(v, 38)).toBe('fact');
      expect(v.getUint32(46, true)).toBe(4);
    }
  });

  it('32-Bit-Float ist bitgleich (kein Dither, kein Clamping)', async () => {
    const src = new Float32Array([0.123456789, -1.5, 2, 1e-9]);
    const v = await bytes(encodeWav([src, src], 48000, { format: 'float32', random: () => 0.9 }));
    for (let i = 0; i < src.length; i++) {
      expect(v.getUint32(58 + i * 8, true)).toBe(new Uint32Array(src.buffer)[i]);
      expect(v.getUint32(58 + i * 8 + 4, true)).toBe(new Uint32Array(src.buffer)[i]);
    }
  });

  it('24-Bit-Werte als vorzeichenbehaftete Little-Endian-Tripel', async () => {
    const v = await bytes(encodeWav([new Float32Array([-1, 0.5])], 44100, { format: 'pcm24', dither: false }));
    const read24 = (o: number) => (v.getUint8(o) | (v.getUint8(o + 1) << 8) | (v.getInt8(o + 2) << 16));
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(24, true)).toBe(44100);
    expect(read24(44)).toBe(-8388608);
    expect(read24(47)).toBe(4194304);
  });
});

describe('Stem-Paket (J5)', () => {
  const stems = Array.from({ length: 8 }, (_, i) => ({
    name: `Kanal ${i + 1}`,
    channels: [new Float32Array(100 + i * 10).fill(0.25), new Float32Array(100 + i * 10).fill(-0.25)],
    startFrame: 5 + i * 3,
  }));

  it('alle 8 Kanäle gleich lang mit gleichem Startpunkt, Audio an richtiger Position', () => {
    const { startFrame, frames, aligned } = alignStems(stems);
    expect(startFrame).toBe(5);
    expect(frames).toBe(Math.max(...stems.map((s) => s.startFrame + s.channels[0].length)) - 5);
    expect(aligned).toHaveLength(8);
    for (const [i, st] of aligned.entries()) {
      for (const ch of st) expect(ch.length).toBe(frames);
      const off = stems[i].startFrame - 5;
      expect(st[0][off - 1] ?? 0).toBe(0);
      expect(st[0][off]).toBe(0.25);
      expect(st[1][off]).toBe(-0.25);
    }
  });

  it('WAV-Dateien gleich groß, JSON mit BPM, Taktart, Kanalnamen; ein Download-Durchlauf', async () => {
    const pkg = buildStemPackage({ stems, sampleRate: 96000, format: 'pcm24', bpm: 124, timeSignature: [4, 4], baseName: 'set' });
    expect(pkg.files).toHaveLength(9);
    const wavSizes = new Set(pkg.files.slice(0, 8).map((f) => f.blob.size));
    expect(wavSizes.size).toBe(1);
    const json = JSON.parse(await pkg.files[8].blob.text());
    expect(json.bpm).toBe(124);
    expect(json.timeSignature).toEqual([4, 4]);
    expect(json.channels.map((c: { name: string }) => c.name)).toEqual(stems.map((s) => s.name));
    expect(json.frames).toBe(pkg.manifest.frames);
    const saved: string[] = [];
    expect(downloadStemPackage(pkg, (_b, n) => saved.push(n))).toBe(9);
    expect(saved[0]).toBe('set-01-Kanal-1.wav');
    expect(saved[8]).toBe('set.json');
  });

  it('ohne bekannte Taktart/BPM → null statt erfundener Werte', () => {
    const pkg = buildStemPackage({ stems: stems.slice(0, 1), sampleRate: 48000, format: 'float32' });
    expect(pkg.manifest.bpm).toBeNull();
    expect(pkg.manifest.timeSignature).toBeNull();
    expect(() => buildStemPackage({ stems: [], sampleRate: 48000, format: 'pcm16' })).toThrow();
  });
});
