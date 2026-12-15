import { describe, expect, it } from 'vitest';
import { ItSynthBank } from '../src/core/instrument/itSynthVoice';
import { toPitchDef } from '../src/audio/instrumentNoteBridge';
import { getInstrument } from '../src/core/instrument/catalog';

// Die additiven akustischen Instrumente 1..50 klingen über den produktiven
// V2-Pfad: InstrumentDefinition → toPitchDef → ItSynthBank (V2SinkEngine.itSynth).
const SR = 48000; // Testumgebung: kein AudioWorklet-`sampleRate` → 48 kHz
const BLOCK = 128;

/** Je Familie ein Vertreter mit Tiefpass (Grundton bleibt erhalten). */
const FAMILIES: Array<[family: string, id: number]> = [
  ['keys', 1], ['strings', 11], ['pluck', 17], ['brass', 26],
  ['woodwind', 34], ['voice', 46], ['perc', 8], ['drone', 41],
];

function bankFor(id: number): ItSynthBank {
  const def = getInstrument(id);
  if (!def) throw new Error(`Instrument ${id} fehlt`);
  const bank = new ItSynthBank();
  bank.config(toPitchDef(def));
  return bank;
}

function render(bank: ItSynthBank, samples: number): Float32Array {
  const out = new Float32Array(samples);
  const block = new Float32Array(BLOCK);
  for (let pos = 0; pos < samples; pos += BLOCK) {
    bank.renderBlock(block);
    out.set(block.subarray(0, Math.min(BLOCK, samples - pos)), pos);
  }
  return out;
}

function rms(x: Float32Array, from = 0, to = x.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
}

/** Goertzel-Leistung bei `freq`. */
function power(x: Float32Array, freq: number): number {
  const w = 2 * Math.PI * freq / SR;
  const c = 2 * Math.cos(w);
  let s1 = 0; let s2 = 0;
  for (let i = 0; i < x.length; i++) {
    // Hann-Fenster gegen Leckeffekt
    const s0 = x[i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (x.length - 1))) + c * s1 - s2;
    s2 = s1; s1 = s0;
  }
  return s1 * s1 + s2 * s2 - c * s1 * s2;
}

/** Stärkste Frequenz im Raster 0,25-Halbton um `center` (±6 Halbtöne). */
function dominantNear(x: Float32Array, center: number): number {
  let best = center; let bestP = -1;
  for (let q = -24; q <= 24; q++) {
    const f = center * Math.pow(2, q / 48);
    const p = power(x, f);
    if (p > bestP) { bestP = p; best = f; }
  }
  return best;
}

function semisBetween(a: number, b: number): number {
  return 12 * Math.log2(a / b);
}

describe('akustische Instrumente 1..50 über den V2-itSynth', () => {
  it.each(FAMILIES)('%s (#%i): Note-On hörbar, endlich, richtige Grundfrequenz', (_family, id) => {
    const bank = bankFor(id);
    bank.noteOn(57, 1); // A3 = 220 Hz
    const out = render(bank, SR / 4);
    for (const v of out) expect(Number.isFinite(v)).toBe(true);
    expect(rms(out, 0, 4096)).toBeGreaterThan(0.005);
    let peak = 0;
    for (const v of out) peak = Math.max(peak, Math.abs(v));
    expect(peak).toBeLessThan(1.5);
    const f0 = dominantNear(out.subarray(0, 8192), 220);
    expect(Math.abs(semisBetween(f0, 220))).toBeLessThanOrEqual(0.26);
  });

  it.each(FAMILIES)('%s (#%i): Note-Off klingt ohne Klick aus', (_family, id) => {
    const bank = bankFor(id);
    bank.noteOn(57, 1);
    render(bank, 2048);
    bank.noteOff(57);
    const tail = render(bank, SR); // 1 s – länger als jede Release-Zeit
    for (const v of tail) expect(Number.isFinite(v)).toBe(true);
    // Kein Sprung beim Loslassen: erster Release-Wert nahe dem Pegel davor.
    expect(Math.abs(tail[0])).toBeLessThan(1);
    // Ausgeklungen: am Ende Stille, Stimme freigegeben.
    expect(rms(tail, tail.length - 4096)).toBe(0);
    expect(bank.hasActiveVoices()).toBe(false);
    // Hüllkurve endet stetig: letzter hörbarer Abschnitt sehr leise.
    let last = 0;
    for (let i = 0; i < tail.length; i++) if (tail[i] !== 0) last = i;
    expect(rms(tail, Math.max(0, last - 64), last + 1)).toBeLessThan(0.02);
  });

  it('Velocity skaliert den Pegel', () => {
    const loud = bankFor(11); loud.noteOn(57, 1);
    const soft = bankFor(11); soft.noteOn(57, 0.25);
    const rl = rms(render(loud, 4096));
    const rs = rms(render(soft, 4096));
    expect(rs / rl).toBeGreaterThan(0.2);
    expect(rs / rl).toBeLessThan(0.3);
  });

  it('Pitchbend +2 Halbtöne und CC7/CC11-Gain wirken auf die additive Stimme', () => {
    const bank = bankFor(34); // Flöte, Sinus-Teiltöne
    bank.automate('pitchBend', 2, 0.001);
    bank.noteOn(57, 1);
    const bent = render(bank, 8192);
    const f = dominantNear(bent.subarray(1024), 247);
    expect(Math.abs(semisBetween(f, 220 * Math.pow(2, 2 / 12)))).toBeLessThanOrEqual(0.26);

    const ref = bankFor(34); ref.noteOn(57, 1);
    const quiet = bankFor(34); quiet.automate('expression', 0.5, 0.001); quiet.noteOn(57, 1);
    const ratio = rms(render(quiet, 8192), 4096) / rms(render(ref, 8192), 4096);
    expect(ratio).toBeGreaterThan(0.45);
    expect(ratio).toBeLessThan(0.55);
  });

  it('alle 50 Patches liefern endliches, hörbares Signal (keine NaN)', () => {
    for (let id = 1; id <= 50; id++) {
      const bank = bankFor(id);
      bank.noteOn(60, 0.8);
      const out = render(bank, 4096);
      let finite = true;
      for (const v of out) if (!Number.isFinite(v)) finite = false;
      expect(finite, `#${id}`).toBe(true);
      expect(rms(out), `#${id}`).toBeGreaterThan(0.001);
    }
  });
});
