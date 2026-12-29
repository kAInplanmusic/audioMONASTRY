/** dspMONK-Ausgang (Betreiber 2026-12-29): Weichen, Matrix, Laufzeit, FIR, Loudness, Limiter und Schutz beim Umschalten. */
import { describe, expect, it } from 'vitest';
import { crossoverSections, linearPhaseFir, linearPhaseTaps, sectionsMagnitude } from '../src/core/dsp/crossover';
import { LiveFir } from '../src/core/dsp/liveFir';
import { SpeakerEngine } from '../src/core/dsp/speakerEngine';
import { SPEAKER_LAYOUTS, speakerFirIds, speakerSettings } from '../src/core/dsp/speakerSettings';
import { decodeFir, encodeFir, parseFir, resampleFir } from '../src/core/dsp/firImport';

const SR = 48000, N = 128;
type Out = Float32Array[];
const setup = (raw: object) => speakerSettings({ on: true, ...raw });
function run(engine: SpeakerEngine, frames: number, channels: number, left: (i: number) => number, right = left, from = 0): Out {
  const out = Array.from({ length: channels }, () => new Float32Array(frames));
  const l = new Float32Array(N), r = new Float32Array(N), block = Array.from({ length: channels }, () => new Float32Array(N));
  for (let o = 0; o < frames; o += N) {
    for (let i = 0; i < N; i++) { l[i] = left(from + o + i); r[i] = right(from + o + i); }
    engine.process(l, r, block, N);
    block.forEach((b, c) => out[c].set(b, o));
  }
  return out;
}
const sine = (hz: number, amp = 0.25) => (i: number) => amp * Math.sin((2 * Math.PI * hz * i) / SR);
const peak = (x: Float32Array, from = 0) => { let p = 0; for (let i = from; i < x.length; i++) p = Math.max(p, Math.abs(x[i])); return p; };
/** Pegel (Effektivwert) des letzten Viertels gegen einen Sinus mit `amp`. */
const dbOf = (x: Float32Array, amp = 0.25) => { const from = x.length * 3 / 4; let p = 0; for (let i = from; i < x.length; i++) p += x[i] * x[i]; return 10 * Math.log10(p / (x.length - from) / (amp * amp / 2)); };
const FR = 48000 - (48000 % N);

it('LiveFir: gleich der direkten Faltung, ohne Verzögerung, bei jeder Länge und Phase', () => {
  let seed = 1; const rnd = () => ((seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5);
  for (const [taps, phase] of [[1, 0], [128, 0], [2048, 3], [2049, 5], [5000, 0], [5000, 7]]) {
    const ir = Float32Array.from({ length: taps }, () => rnd() * 0.1), n = 128 * 80, x = Float32Array.from({ length: n }, rnd), y = x.slice(), fir = new LiveFir(ir, phase);
    for (let o = 0; o < n; o += 128) fir.process(y.subarray(o, o + 128));
    let worst = 0;
    for (let i = 0; i < n; i += 7) { let v = 0; for (let k = Math.max(0, i - n); k < taps && k <= i; k++) v += ir[k] * x[i - k]; worst = Math.max(worst, Math.abs(v - y[i])); }
    expect(worst, `${taps} Taps, Phase ${phase}`).toBeLessThan(1e-5);
  }
});

it('parseFir liest Stereo-WAV mit EXTENSIBLE-Kopf und 32-Bit-Float', () => {
  const frames = [[1, 0.5], [0.25, -0.5], [0, 0.125]], b = new ArrayBuffer(12 + 8 + 40 + 8 + frames.length * 8), v = new DataView(b);
  const text = (o: number, t: string) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  text(0, 'RIFF'); v.setUint32(4, b.byteLength - 8, true); text(8, 'WAVEfmt '); v.setUint32(16, 40, true);
  v.setUint16(20, 0xfffe, true); v.setUint16(22, 2, true); v.setUint32(24, 96000, true); v.setUint32(28, 768000, true); v.setUint16(32, 8, true); v.setUint16(34, 32, true); v.setUint16(36, 22, true); v.setUint16(44, 3, true);
  text(60, 'data'); v.setUint32(64, frames.length * 8, true);
  frames.forEach(([l, r], i) => { v.setFloat32(68 + i * 8, l, true); v.setFloat32(72 + i * 8, r, true); });
  const fir = parseFir('raum.wav', new Uint8Array(b));
  expect(fir.rate).toBe(96000);
  expect(fir.channels.map((c) => [...c])).toEqual([[1, 0.25, 0], [0.5, -0.5, 0.125]]);
});

describe('Frequenzweichen', () => {
  it('Linkwitz-Riley: −6 dB an der Trennfrequenz, Butterworth: −3 dB', () => {
    for (const side of ['lowpass', 'highpass'] as const) {
      expect(20 * Math.log10(sectionsMagnitude(crossoverSections(side, 'lr24', 1000, SR), 1000, SR))).toBeCloseTo(-6.02, 1);
      expect(20 * Math.log10(sectionsMagnitude(crossoverSections(side, 'bw18', 1000, SR), 1000, SR))).toBeCloseTo(-3.01, 1);
    }
    // Eine Oktave unter 1 kHz: rund 48 dB bei LR48.
    expect(20 * Math.log10(sectionsMagnitude(crossoverSections('highpass', 'lr48', 1000, SR), 500, SR))).toBeLessThan(-46);
  });
  it('linearphasig: gleicher Betrag, symmetrisch um die halbe Länge', () => {
    const sections = crossoverSections('highpass', 'lr24', 300, SR), fir = linearPhaseFir(sections, SR), half = linearPhaseTaps(SR) / 2;
    for (let i = 1; i < half; i += 37) expect(fir[half - i]).toBeCloseTo(fir[half + i], 6);
    for (const hz of [100, 300, 1000, 8000]) {
      let re = 0, im = 0;
      fir.forEach((v, i) => { re += v * Math.cos((2 * Math.PI * hz * i) / SR); im -= v * Math.sin((2 * Math.PI * hz * i) / SR); });
      expect(Math.abs(Math.hypot(re, im) - sectionsMagnitude(sections, hz, SR))).toBeLessThan(0.01);
    }
  });
});

describe('Lautsprecher-Ausgang', () => {
  it('Stereo ohne Bearbeitung kommt nach der Einblendung unverändert heraus', () => {
    const e = new SpeakerEngine(SR); e.configure(setup({}), new Map());
    const out = run(e, FR, 4, sine(440), sine(900));
    for (let i = 24000; i < FR; i += 91) { expect(out[0][i]).toBeCloseTo(sine(440)(i), 5); expect(out[1][i]).toBeCloseTo(sine(900)(i), 5); }
    expect(peak(out[2]) + peak(out[3]), 'Gerätekanäle ohne Einstellung bleiben still').toBe(0);
  });

  it.each([false, true])('2-Wege: Tief- und Hochton getrennt, Summe glatt (linear=%s)', (linear) => {
    const e = new SpeakerEngine(SR); e.configure(setup({ out: SPEAKER_LAYOUTS.way2.out, linear }), new Map());
    expect(e.latencySamples).toBe(linear ? linearPhaseTaps(SR) / 2 : 0);
    for (const hz of [200, 2000, 12000]) {
      const out = run(e, FR, 4, sine(hz));
      if (hz === 200) { expect(dbOf(out[0])).toBeCloseTo(0, 1); expect(dbOf(out[1])).toBeLessThan(-60); }
      if (hz === 12000) { expect(dbOf(out[0])).toBeLessThan(-50); expect(dbOf(out[1])).toBeCloseTo(0, 1); }
      expect(dbOf(out[0].map((v, i) => v + out[1][i])), `${hz} Hz`).toBeCloseTo(0, 1);
    }
  });

  it('der Hochtöner hört beim Einschalten und Umschalten nie Bass', () => {
    const e = new SpeakerEngine(SR), bass = sine(50, 0.9);
    e.configure(setup({ out: SPEAKER_LAYOUTS.way2.out }), new Map());
    expect(peak(run(e, FR, 4, bass)[1])).toBeLessThan(0.01);
    e.configure(setup({ out: SPEAKER_LAYOUTS.way2.out, linear: true }), new Map());
    expect(peak(run(e, FR, 4, bass, bass, FR)[1])).toBeLessThan(0.01);
    const moved = SPEAKER_LAYOUTS.way2.out.map((c) => ({ ...c, ...('hpHz' in c ? { hpHz: 2500 } : { lpHz: 2500 }) }));
    e.configure(setup({ out: moved }), new Map());
    expect(peak(run(e, FR, 4, bass, bass, 2 * FR)[1])).toBeLessThan(0.01);
  });

  it('Matrix, Pegel, Polarität, Stumm und Laufzeit je Kanal', () => {
    const e = new SpeakerEngine(SR);
    e.configure(setup({ out: [{ l: 1, r: 0, delay: 10 }, { l: 0.5, r: 0.5, gain: -6, invert: true }, { l: 1, r: 1, mute: true }] }), new Map());
    const out = run(e, FR, 3, sine(100), sine(100));
    for (let i = 24000; i < FR; i += 77) { expect(out[0][i]).toBeCloseTo(sine(100)(i - 480), 5); expect(out[1][i]).toBeCloseTo(-sine(100)(i) * 10 ** (-6 / 20), 5); }
    expect(peak(out[2])).toBe(0);
  });

  it('Limiter hält die Schwelle auch bei Sprüngen', () => {
    const e = new SpeakerEngine(SR); e.configure(setup({ out: [{ l: 1, limit: -12 }] }), new Map());
    const out = run(e, FR, 1, (i) => (i > 9000 ? sine(80, 1)(i) : 0));
    expect(peak(out[0])).toBeLessThanOrEqual(10 ** (-12 / 20) + 1e-6);
    expect(peak(out[0], 24000)).toBeGreaterThan(0.24);
  });

  it('Loudness hebt Bass und Höhen nur unter der Referenzlautstärke an', () => {
    const level = (volume: number, hz: number) => {
      const e = new SpeakerEngine(SR); e.configure(setup({ volume, loudness: { on: true, ref: 0, bass: 8, treble: 4 }, out: [{ l: 1 }] }), new Map());
      return dbOf(run(e, FR, 1, sine(hz))[0]) - volume;
    };
    expect(level(0, 30)).toBeCloseTo(0, 1);
    expect(level(-20, 30)).toBeGreaterThan(6);
    expect(level(-20, 12000)).toBeGreaterThan(3);
    expect(Math.abs(level(-20, 700))).toBeLessThan(0.5);
  });

  it('FIR: Raumkorrektur und Kanalfilter wirken, fehlende Dateien lassen den alten Stand stehen', () => {
    const delta = (at: number, v: number) => { const x = new Float32Array(at + 1); x[at] = v; return x; };
    const e = new SpeakerEngine(SR);
    const s = setup({ room: 'raum01', out: [{ l: 1 }, { r: 1, fir: { id: 'kanal1', ch: 1 } }] });
    expect(speakerFirIds(s)).toEqual(['raum01', 'kanal1']);
    expect(() => e.configure(s, new Map())).toThrow(/fehlt/);
    e.configure(s, new Map([['raum01', [delta(100, 0.5)]], ['kanal1', [delta(0, 9), delta(300, 1)]]]));
    const out = run(e, FR, 2, sine(100));
    for (let i = 24000; i < FR; i += 77) { expect(out[0][i]).toBeCloseTo(0.5 * sine(100)(i - 100), 5); expect(out[1][i]).toBeCloseTo(0.5 * sine(100)(i - 400), 5); }
  });

  it('klemmt fremde Werte und nimmt höchstens 8 Kanäle', () => {
    const s = speakerSettings({ on: true, volume: 40, out: Array(12).fill({ l: 9, hp: 'quatsch', delay: -5, fir: { id: '../x' } }) });
    expect(s.volume).toBe(0); expect(s.out).toHaveLength(8);
    expect(s.out[0]).toMatchObject({ l: 1, hp: 'off', delay: 0, fir: null });
    expect(speakerSettings(null)).toMatchObject({ on: false, out: [{ l: 1, r: 0 }, { l: 0, r: 1 }] });
  });
});

describe('FIR-Dateien', () => {
  const text = (s: string) => new TextEncoder().encode(s);
  it('liest Text (mono, stereo, REW) und übersteht die Ablage', () => {
    expect(parseFir('a.txt', text('1\n0.5\n-0.25\n'), 96000)).toEqual({ rate: 96000, channels: [Float32Array.of(1, 0.5, -0.25)] });
    const st = parseFir('b.csv', text('1, 0\n0, 1'));
    expect(st.channels).toEqual([Float32Array.of(1, 0), Float32Array.of(0, 1)]);
    expect(decodeFir(encodeFir(st))).toEqual(st);
    const rew = parseFir('rew.txt', text('* Impulse Response data saved by REW\n0.9 // Peak value\n2.2675736961451248E-5 // Sample interval (seconds)\n* Data start\n0.1\n0.9\n'));
    expect(rew.rate).toBe(44100); expect(rew.channels[0]).toHaveLength(2);
    expect(() => parseFir('x.txt', text('hallo'))).toThrow();
    expect(() => parseFir('x.txt', text('0\n0'))).toThrow(/Nullen/);
  });
  it('Umrechnen auf die Geräterate erhält den Frequenzgang', () => {
    const fir = { rate: 44100, channels: [linearPhaseFir(crossoverSections('lowpass', 'lr24', 1000, 44100), 44100)] };
    const [c] = resampleFir(fir, 96000);
    for (const hz of [100, 1000, 3000]) {
      let re = 0, im = 0;
      c.forEach((v, i) => { re += v * Math.cos((2 * Math.PI * hz * i) / 96000); im -= v * Math.sin((2 * Math.PI * hz * i) / 96000); });
      expect(Math.abs(Math.hypot(re, im) - sectionsMagnitude(crossoverSections('lowpass', 'lr24', 1000, 44100), hz, 44100))).toBeLessThan(0.01);
    }
  });
});
