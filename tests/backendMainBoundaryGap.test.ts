import { describe, expect, it } from 'vitest';
import { BackendMainMixer } from '../server/backendMainMixer';
import { BACKEND_MAIN_FADE_SAMPLES, backendMainBlockFrames, type BackendMainBlockMs } from '../server/backendMainBlock';

import { limiterOffProvider } from './fixtures/limiterOff';

// Betreiber 2026-12-15: Limiter standardmäßig an – diese Tests prüfen die Stufen davor (Limiter ausdrücklich aus).
const LIMITER_OFF = limiterOffProvider();

// TODO 3.1: Ausblenden vor einer Lücke, die genau an einer Blockgrenze beginnt (über den Main-Vorlauf).
const rate = 96000, packet = 960, total = rate * 0.4, gapStart = 19200, gapEnd = 28800; // 200–300 ms: Grenze in 10/20/100 ms
const value = (frame: number, ch: number) => Math.round(Math.sin(frame * 0.003 + ch) * 3e6) + 1e6;
const pcm = (start: number) => {
  const b = new Uint8Array(packet * 6);
  for (let f = 0; f < packet; f++) for (let ch = 0; ch < 2; ch++) { const v = value(start + f, ch), o = (f * 2 + ch) * 3; b[o] = v & 255; b[o + 1] = (v >> 8) & 255; b[o + 2] = (v >> 16) & 255; }
  return b;
};
/** Mit vollem Vorlauf: alle Pakete liegen vor dem ersten Mix in der Warteschlange (≤ 2 s Fenster). */
function render(blockMs: BackendMainBlockMs, withGap: boolean): Buffer {
  const mixer = new BackendMainMixer(rate, LIMITER_OFF, { fadeSamples: BACKEND_MAIN_FADE_SAMPLES, reuseOutput: true });
  let seq = 0;
  for (let f = 0; f < total; f += packet) if (!withGap || f < gapStart || f >= gapEnd) mixer.enqueue('song', seq++, f, pcm(f));
  const out: Buffer[] = [], frames = backendMainBlockFrames(rate, blockMs);
  while (mixer.frame < total) out.push(Buffer.from(mixer.mix(frames).pcm));
  return Buffer.concat(out);
}
const at = (b: Buffer, frame: number, ch: number) => b.readIntLE((frame * 2 + ch) * 3, 3);

describe('TODO 3.1 Lücke an der Blockgrenze', () => {
  it('bleibt ohne Lücke bitgleich zur Eingabe (alle Raster)', () => {
    for (const ms of [10, 20, 100] as const) {
      const out = render(ms, false);
      for (let f = 0; f < total; f++) for (let ch = 0; ch < 2; ch++) if (at(out, f, ch) !== value(f, ch)) throw new Error(`${ms} ms: Frame ${f}`);
    }
  });
  for (const ms of [10, 20, 100] as const) {
    it(`blendet vor einer Lücke an der Blockgrenze aus (${ms} ms)`, () => {
      expect(gapStart % backendMainBlockFrames(rate, ms)).toBe(0);
      const out = render(ms, true), len = BACKEND_MAIN_FADE_SAMPLES;
      for (let f = 0; f < len; f++) for (let ch = 0; ch < 2; ch++) {
        const frame = gapStart - len + f;
        expect(Math.abs(at(out, frame, ch) - value(frame, ch) * ((len - f) / (len + 1)))).toBeLessThanOrEqual(1); // Float32-Rundung
      }
      expect(at(out, gapStart - len - 1, 0)).toBe(value(gapStart - len - 1, 0)); // davor unverändert
      for (let f = gapStart; f < gapEnd; f++) expect(at(out, f, 0)).toBe(0);
      expect(Math.abs(at(out, gapStart - 1, 0))).toBeLessThan(Math.abs(value(gapStart - 1, 0)) / len * 2);
      expect(out.equals(render(100, true))).toBe(true); // rasterunabhängig
    });
  }
  it('ohne Folgedaten (Stromende/verspätet) unverändert wie bisher', () => {
    const mixer = new BackendMainMixer(rate, LIMITER_OFF, { fadeSamples: BACKEND_MAIN_FADE_SAMPLES });
    mixer.enqueue('song', 0, 0, pcm(0));
    const out = mixer.mix(packet).pcm;
    expect(at(out, packet - 1, 0)).toBe(value(packet - 1, 0));
  });
});
