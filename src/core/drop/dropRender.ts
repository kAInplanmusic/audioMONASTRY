/**
 * dropMONK – rechnet einen Drop-Plan in Ton um (Main-Thread, nie im Audioblock).
 *
 * Überlagerung und Teilung entstehen als ein Stück fertiger Ton, das genau einen Abschnitt
 * des laufenden Titels ersetzt (`TitlePatch`): Anfang und Ende blenden auf das Original.
 * Der Titel läuft dabei unverändert weiter – Tempo, Sprünge und Key Lock des Pults wirken
 * auch auf den Drop, und Monitor und Main hören zwangsläufig dasselbe.
 *
 * Alles ist aus Plan, Startwert und Tondaten berechnet: gleicher Plan, gleicher Ton (Vorhören
 * beim dropMONK-Halter, beim DJ und im Main). Die Rechnung läuft als Generator, damit sie die
 * Oberfläche nicht blockiert.
 */
import { createSeededRandom } from '../../utils/random';
import type { PadCurveKind, PadCurveShape, PadSound, SplitStyle } from '../session/djHandoff';
import { KeyLockStretcher } from '../audio/live/keyLockStretcher';

export interface Pcm { left: Float32Array; right: Float32Array | null; sampleRate: number }
/** Taktraster: Tempo und Zeitpunkt des ersten Schlags (s). */
export interface Grid { bpm: number; first: number }
/** Ersatz-Ton für `left.length` Frames des Titels ab Frame `at`. */
export interface TitlePatch { at: number; left: Float32Array; right: Float32Array | null }
type Slice<T> = Generator<void, T, void>;

/** So viele Frames am Stück, dann darf der Aufrufer Luft holen. */
const SLICE = 24_000;
const EDGE_S = 0.004;
const beatFrames = (grid: Grid, sampleRate: number) => (60 / grid.bpm) * sampleRate;

/** Zustandsvariables Filter (TPT): stabil, wenn sich die Frequenz bewegt. */
class Svf {
  private a = 0; private b = 0; private g = 0; private d = 1;
  lp = 0; hp = 0;
  constructor(private readonly rate: number, private readonly k = 1.2) {}
  set(hz: number): this {
    this.g = Math.tan(Math.PI * Math.min(0.45, Math.max(10, hz) / this.rate));
    this.d = 1 / (1 + this.g * (this.g + this.k));
    return this;
  }
  run(x: number): this {
    const hp = (x - (this.g + this.k) * this.a - this.b) * this.d;
    const v = this.g * hp, bp = v + this.a, w = this.g * bp, lp = w + this.b;
    this.a = bp + v; this.b = lp + w;
    this.lp = lp; this.hp = hp;
    return this;
  }
}

/** Nächster Taktgruppen-Anfang (Standard 4 Takte) nach `position` + `lead` (s). */
export function nextPhrase(grid: Grid, position: number, lead: number, beats = 16): number {
  const period = 60 / grid.bpm;
  return grid.first + Math.max(0, Math.ceil((position + lead - grid.first) / period / beats - 1e-6)) * beats * period;
}

/**
 * Raster aus der gespeicherten Analyse nachschärfen: die Analyse kennt den ersten Schlag nur
 * auf ~23 ms genau. Gesucht wird die Lage (±30 ms) und das Tempo (±0,3 %), bei denen die
 * Anschläge am besten auf dem Raster liegen.
 */
export function refineGrid(pcm: Pcm, rough: Grid): Grid {
  const hop = Math.max(1, Math.round(pcm.sampleRate * 0.002));
  const frames = Math.floor(pcm.left.length / hop);
  if (frames < 100 || !(rough.bpm > 0)) return rough;
  const onset = new Float32Array(frames);
  let before = 0, peak = 0;
  for (let f = 0; f < frames; f++) {
    let e = 0;
    for (let i = f * hop, end = i + hop; i < end; i++) e += Math.abs(pcm.left[i]);
    onset[f] = Math.max(0, e - before);
    peak = Math.max(peak, onset[f]);
    before = e;
  }
  if (peak <= 0) return rough;
  const hopS = hop / pcm.sampleRate, length = frames * hopS;
  const score = (bpm: number, first: number): number => {
    const period = 60 / bpm, beats = Math.min(400, Math.floor((length - first) / period));
    let sum = 0;
    for (let b = 0; b < beats; b++) {
      const f = Math.floor((first + b * period) / hopS);
      if (f > 0 && f < frames - 1) sum += Math.max(onset[f], onset[f - 1] * 0.6, onset[f + 1] * 0.6);
    }
    return sum / Math.max(1, beats);
  };
  let best = rough, top = score(rough.bpm, rough.first) * 1.05;
  for (let b = -10; b <= 10; b++) for (let p = -15; p <= 15; p++) {
    const bpm = rough.bpm * (1 + b * 0.0003), first = rough.first + p * 0.002;
    if (first < 0) continue;
    const s = score(bpm, first);
    if (s > top) { top = s; best = { bpm, first }; }
  }
  // Feinlage: Ausgleichsgerade durch die Schwerpunkte der Anschläge um jeden Rasterschlag.
  const period = 60 / best.bpm;
  let w = 0, x = 0, y = 0, xx = 0, xy = 0;
  for (let b = 0; b < 2000; b++) {
    const mid = Math.floor((best.first + b * period) / hopS);
    if (mid + 5 >= frames) break;
    let sum = 0, at = 0;
    for (let f = Math.max(0, mid - 4); f <= mid + 4; f++) { const e = onset[f] ** 2; sum += e; at += e * (f + 0.5) * hopS; }
    if (sum < (peak * 0.15) ** 2) continue;
    const t = at / sum - (best.first + b * period);
    w += sum; x += sum * b; y += sum * t; xx += sum * b * b; xy += sum * b * t;
  }
  const spread = w * xx - x * x;
  if (w <= 0 || spread <= 0) return best;
  const slope = (w * xy - x * y) / spread, shift = (y - slope * x) / w;
  return { bpm: 60 / (period + slope), first: Math.max(0, best.first + shift) };
}

/** Effektivwert eines Abschnitts (Mitte aus beiden Kanälen). */
function rms(pcm: Pcm, from: number, frames: number): number {
  let sum = 0, n = 0;
  for (let i = Math.max(0, from), end = Math.min(pcm.left.length, from + frames); i < end; i += 4) { sum += pcm.left[i] ** 2; n++; }
  return n ? Math.sqrt(sum / n) : 0;
}

const target = (length: number, stereo: boolean): { left: Float32Array; right: Float32Array | null } =>
  ({ left: new Float32Array(length), right: stereo ? new Float32Array(length) : null });
type Out = ReturnType<typeof target>;

/** Mischt einen Einzelklang (mono) an Frame `at`. */
function mix(out: Out, sound: Float32Array, at: number, gain: number): void {
  const start = Math.round(at);
  for (let i = Math.max(0, -start); i < sound.length && start + i < out.left.length; i++) {
    const v = sound[i] * gain;
    out.left[start + i] += v;
    if (out.right) out.right[start + i] += v;
  }
}

function kick(rate: number, pitch = 1): Float32Array {
  const out = new Float32Array(Math.round(rate * 0.28));
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / rate;
    phase += (2 * Math.PI * (48 + 130 * Math.exp(-t * 38)) * pitch) / rate;
    out[i] = Math.sin(phase) * Math.exp(-t * 11) * Math.min(1, (out.length - i) / 200) + (t < 0.003 ? 0.25 * Math.exp(-t * 1200) : 0);
  }
  return out;
}
function noiseHit(rate: number, random: () => number, seconds: number, decay: number, hz: number, tone = 0, pitch = 1): Float32Array {
  const out = new Float32Array(Math.round(rate * seconds));
  const filter = new Svf(rate, 1).set(hz * pitch);
  for (let i = 0; i < out.length; i++) {
    const t = i / rate;
    out[i] = (filter.run(random() * 2 - 1).hp * (tone ? 0.6 : 1) + (tone ? 0.5 * Math.sin(2 * Math.PI * tone * pitch * t) * Math.exp(-t * 22) : 0))
      * Math.exp(-t * decay) * Math.min(1, (out.length - i) / 200);
  }
  return out;
}

/** Anstieg vor dem Einsatz: gefiltertes Rauschen, das heller und lauter wird. */
function addRiser(out: Out, from: number, to: number, rate: number, gain: number, random: () => number): void {
  const filter = new Svf(rate, 0.7);
  for (let i = Math.round(from), n = Math.round(to - from), k = 0; k < n && i < out.left.length; i++, k++) {
    const u = k / n;
    if (k % 64 === 0) filter.set(300 * 2 ** (u * 4.6));
    const v = filter.run(random() * 2 - 1).hp * gain * u * u;
    out.left[i] += v;
    if (out.right) out.right[i] += (filter.lp * 0.4 + filter.hp * 0.6) * gain * u * u;
  }
}

/** Ein- und Ausstieg auf das Original überblenden, Pegelspitzen zähmen. */
function sealPatch(title: Pcm, at: number, out: Out): TitlePatch {
  let peak = 0;
  for (const c of [out.left, out.right]) if (c) for (let i = 0; i < c.length; i++) peak = Math.max(peak, Math.abs(c[i]));
  // Darüber hält der Master-Limiter; mehr Übersteuerung soll er nicht abfangen müssen.
  const scale = peak > 1.25 ? 1.25 / peak : 1;
  const edge = Math.min(Math.round(EDGE_S * title.sampleRate), out.left.length >> 1), n = out.left.length;
  const blend = (c: Float32Array, original: Float32Array) => {
    for (let i = 0; i < n; i++) {
      const w = Math.min(1, i / edge, (n - 1 - i) / edge);
      c[i] = c[i] * scale * w + (1 - w) * (original[at + i] ?? 0);
    }
  };
  blend(out.left, title.left);
  if (out.right) blend(out.right, title.right ?? title.left);
  return { at, left: out.left, right: out.right };
}

export interface OverlayInput {
  title: Pcm; grid: Grid; start: number; bars: number;
  source: Pcm; sourceGrid: Grid; sourceStart: number;
  /** Halbtöne, um die die Spur zur Tonart des Titels rückt. */
  semitones: number; seed: number;
}
/** Ein Takt Anlauf, bevor die Spur einsetzt. */
export const OVERLAY_PICKUP_BARS = 1;

/** Vorhandene Spur auf ein anderes Lied: ein Takt Anlauf, dann läuft die Spur im Tempo des Titels mit. */
export function* renderOverlay(o: OverlayInput): Slice<TitlePatch> {
  const rate = o.title.sampleRate, beat = beatFrames(o.grid, rate), random = createSeededRandom(o.seed);
  const at = Math.round(o.start * rate), pickup = Math.round(OVERLAY_PICKUP_BARS * 4 * beat);
  const total = Math.round((OVERLAY_PICKUP_BARS + o.bars) * 4 * beat);
  const out = target(total, o.title.right !== null);
  const tl = o.title.left, tr = o.title.right ?? tl;
  const level = rms(o.title, at, total);
  // Tempo angleichen; doppeltes/halbes Tempo zählt als gleich.
  const base = o.source.sampleRate / rate, step = tempoRatio(o.grid.bpm, o.sourceGrid.bpm) * base, pitch = 2 ** (o.semitones / 12) * base;
  const gain = Math.min(2.5, (level * 0.95) / Math.max(1e-4, rms(o.source, Math.round(o.sourceStart * o.source.sampleRate), o.bars * 4 * Math.round(beatFrames(o.sourceGrid, o.source.sampleRate)))));
  const src = { left: o.source.left, right: o.source.right ?? undefined, loop: false, loopStart: 0, loopEnd: 0 };
  const plain = Math.abs(step - pitch) < 1e-6 * base;
  const stretch = new KeyLockStretcher(rate);
  let position = o.sourceStart * o.source.sampleRate;
  if (!plain) stretch.reset(position, pitch);
  const hpL = new Svf(rate).set(170), hpR = new Svf(rate).set(170), upL = new Svf(rate), upR = new Svf(rate);
  const fadeOut = Math.round(4 * beat);
  for (let i = 0; i < total; i++) {
    const l = tl[at + i] ?? 0, r = tr[at + i] ?? 0;
    if (i < pickup) {
      const u = i / pickup;
      if (i % 64 === 0) { upL.set(20 + 700 * u * u); upR.set(20 + 700 * u * u); }
      // Letzter halber Schlag vor dem Einsatz: Luft.
      const g = Math.min(1, Math.max(0, (pickup - beat / 2 - i) / 200));
      out.left[i] = upL.run(l).hp * g;
      if (out.right) out.right[i] = upR.run(r).hp * g;
    } else {
      let sl: number, sr: number;
      if (plain) {
        const p = Math.floor(position), f = position - p, a = src.left, b = src.right ?? a;
        sl = (a[p] ?? 0) * (1 - f) + (a[p + 1] ?? 0) * f;
        sr = (b[p] ?? 0) * (1 - f) + (b[p + 1] ?? 0) * f;
      } else { stretch.tick(src, position, step, pitch); sl = stretch.outL; sr = stretch.outR; }
      position += step;
      const g = gain * Math.min(1, (total - i) / fadeOut);
      if (!out.right) sl = (sl + sr) / 2;
      out.left[i] = l * 0.78 + hpL.run(sl).hp * g;
      if (out.right) out.right[i] = r * 0.78 + hpR.run(sr).hp * g;
    }
    if (i % SLICE === SLICE - 1) yield;
  }
  addRiser(out, 0, pickup - beat / 2, rate, level * 0.8, random);
  mix(out, noiseHit(rate, random, 0.9, 5, 900), pickup, level * 1.2);
  mix(out, kick(rate), pickup, Math.min(0.8, level * 3));
  return sealPatch(o.title, at, out);
}

/** Tempo-Verhältnis der Spur; doppelt/halb wird zurückgefaltet (0,707 … 1,414). */
export function tempoRatio(target: number, source: number): number {
  let r = target / source;
  while (r > Math.SQRT2) r /= 2;
  while (r < Math.SQRT1_2) r *= 2;
  return r;
}

export interface SplitInput {
  title: Pcm; grid: Grid; start: number; style: SplitStyle; buildBars: number; dropBars: number;
  /** Grundton des Titels (Hz, Basslage). */
  root: number; seed: number;
}
/** Kick/Snare/Bass je Sechzehntel eines Takts. */
const PATTERN: Record<SplitStyle, { kick: number[]; snare: number[]; hat: number[]; bass: number[]; chop: number[] }> = {
  riser: { kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14], bass: [2, 3, 6, 7, 10, 11, 14, 15], chop: [0, 3, 6, 10] },
  stutter: { kick: [0, 4, 8, 12], snare: [12], hat: [2, 6, 10, 14], bass: [2, 6, 10, 14], chop: [0, 1, 2, 3, 6, 8, 9, 10, 11, 14] },
  halftime: { kick: [0, 10], snare: [8], hat: [0, 2, 4, 6, 10, 12, 14], bass: [0, 6, 10], chop: [0, 4, 12] },
  break: { kick: [0, 7, 10], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14], bass: [0, 3, 7, 10], chop: [2, 5, 8, 13] },
};

/** Laufendes Lied teilen: Aufbau aus dem Lied selbst → Schnitt → Drop → das Lied läuft im Takt weiter. */
export function* renderSplit(o: SplitInput): Slice<TitlePatch> {
  const rate = o.title.sampleRate, beat = beatFrames(o.grid, rate), step = beat / 4, random = createSeededRandom(o.seed);
  const at = Math.round(o.start * rate), build = Math.round(o.buildBars * 4 * beat), total = Math.round((o.buildBars + o.dropBars) * 4 * beat);
  const out = target(total, o.title.right !== null);
  const tl = o.title.left, tr = o.title.right ?? tl;
  const level = Math.max(0.03, rms(o.title, at, total));
  const cut = build - (o.style === 'break' ? 2 : 1) * beat;
  const fl = new Svf(rate), fr = new Svf(rate);
  for (let i = 0; i < build; i++) {
    const u = i / build;
    let from = i;
    if (o.style === 'stutter' && u >= 0.5) {
      // Immer kürzere Wiederholung des Schlags in der Mitte des Aufbaus.
      const size = u < 0.75 ? beat : u < 0.875 ? beat / 2 : beat / 4, k = i - build / 2;
      from = Math.round(build / 2 + (k % size));
    }
    if (i % 64 === 0) {
      const hz = o.style === 'halftime' || o.style === 'break' ? 18_000 * 2 ** (-5 * u) : 20 + 600 * u * u;
      fl.set(hz); fr.set(hz);
    }
    const low = o.style === 'halftime' || o.style === 'break';
    const g = Math.min(1, Math.max(0, (cut - i) / 240));
    fl.run(tl[at + from] ?? 0);
    out.left[i] = (low ? fl.lp : fl.hp) * g;
    if (out.right) { fr.run(tr[at + from] ?? 0); out.right[i] = (low ? fr.lp : fr.hp) * g; }
    if (i % SLICE === SLICE - 1) yield;
  }
  const snare = noiseHit(rate, random, 0.2, 18, 1200, 190), hat = noiseHit(rate, random, 0.06, 70, 7000), boom = kick(rate);
  const hit = Math.min(0.75, level * 3.2);
  if (build > 0) {
    addRiser(out, 0, cut, rate, level * (o.style === 'break' ? 0.5 : 1.1), random);
    if (o.style === 'riser' || o.style === 'stutter') {
      // Wirbel: Viertel → Achtel → Sechzehntel.
      for (let s = 0, steps = Math.floor(cut / step); s < steps; s++) {
        const u = s / (build / step);
        if (s % (u < 0.5 ? 4 : u < 0.75 ? 2 : 1) === 0) mix(out, snare, s * step, hit * (0.15 + 0.45 * u));
      }
    }
  }
  yield;
  const pattern = PATTERN[o.style], pick = Math.floor(random() * 4);
  // Stücke des Lieds: derselbe Takt, den es gerade spielen würde, neu zusammengesetzt.
  const chopFrames = Math.round(step * (o.style === 'halftime' ? 3.6 : o.style === 'stutter' ? 0.92 : 1.9));
  const slow = o.style === 'halftime' ? 0.5 : 1;
  const bass = new Float32Array(Math.round(step * (o.style === 'halftime' ? 5 : 1.6)));
  const bassLp = new Svf(rate).set(o.style === 'halftime' ? 160 : 420);
  for (let i = 0; i < bass.length; i++) {
    const p = (o.root * i) / rate;
    bass[i] = bassLp.run(o.style === 'halftime' ? Math.sin(2 * Math.PI * p) : 2 * (p - Math.floor(p + 0.5))).lp * Math.min(1, i / 120, (bass.length - i) / 400);
  }
  const hpL = new Svf(rate), hpR = new Svf(rate);
  for (let bar = 0; bar < o.dropBars; bar++) {
    const zero = build + bar * 4 * beat, last = bar === o.dropBars - 1;
    for (const s of pattern.chop) {
      const source = at + Math.round(build + (Math.floor(bar / 2) * 8 + pick) * beat + (s % 4) * step), start = Math.round(zero + s * step);
      hpL.set(190); hpR.set(190);
      for (let i = 0; i < chopFrames && start + i < total; i++) {
        const p = source + Math.floor(i * slow), g = 0.95 * Math.min(1, i / 60, (chopFrames - i) / 200);
        out.left[start + i] += hpL.run(tl[p] ?? 0).hp * g;
        if (out.right) out.right[start + i] += hpR.run(tr[p] ?? 0).hp * g;
      }
    }
    for (const s of pattern.kick) mix(out, boom, zero + s * step, hit);
    for (const s of pattern.snare) mix(out, snare, zero + s * step, hit * 0.7);
    for (const s of pattern.hat) mix(out, hat, zero + s * step, hit * 0.3);
    for (const s of pattern.bass) mix(out, bass, zero + s * step, hit * 0.6);
    // Letzter Takt: Fill zurück ins Lied.
    if (last) for (let s = 12; s < 16; s++) mix(out, snare, zero + s * step, hit * (0.3 + (s - 12) * 0.12));
    yield;
  }
  mix(out, noiseHit(rate, random, 1.4, 3.5, 700), build, level * 1.6);
  return sealPatch(o.title, at, out);
}

export interface PadInput { sound: PadSound; bpm: number; pitch: number; level: number; length: number; loop: boolean; seed: number; sampleRate: number; audio?: Pcm }

/** Form eines Verlaufs (0..1 → 0..1); dieselbe Kurve zeichnet das Terminal. */
export function easeCurve(shape: PadCurveShape, t: number): number {
  switch (shape) {
    case 'exponential': return t * t;
    case 'logarithmic': return Math.sqrt(t);
    case 's-curve': return t * t * (3 - 2 * t);
    case 'stepped': return Math.floor(t * 4) / 4;
    default: return t;
  }
}

/** Wert eines Klangverlaufs an Stelle `u` (0..1); ohne Verlauf der Standardwert. */
function curveAt(sound: PadSound, kind: PadCurveKind, u: number, fallback: number): number {
  let value = fallback, seen = false;
  for (const c of sound.curves) {
    if (c.kind !== kind) continue;
    if (!seen || u >= c.start) value = u <= c.start ? c.from : u >= c.end ? c.to : c.from + (c.to - c.from) * easeCurve(c.shape, (u - c.start) / Math.max(1e-6, c.end - c.start));
    seen = true;
  }
  return value;
}

/**
 * Pad-Klang. Die Verläufe des Pads formen seinen eigenen Klang; fremde Regler bleiben unberührt.
 * PITCH verschiebt jeden Tonanteil, die Länge bleibt taktgenau – auch in der Schleife.
 */
export function* renderPad(o: PadInput): Slice<Pcm> {
  const rate = o.sampleRate, beat = (60 / o.bpm) * rate, pitch = 2 ** (o.pitch / 12), random = createSeededRandom(o.seed);
  const audio = o.audio;
  let frames = Math.max(1, Math.round(o.sound.bars * 4 * beat));
  if (audio) {
    const bars = (audio.left.length / audio.sampleRate) * rate / (4 * beat);
    // Als Schleife ganze Takte, sonst die volle Aufnahme.
    frames = Math.max(1, Math.round((o.loop && bars >= 1 ? Math.round(bars) : bars) * 4 * beat));
  }
  const heard = Math.max(Math.round(0.03 * rate), Math.round(frames * Math.max(0.02, o.length)));
  const out = target(frames, true);
  const right = out.right!;
  if (audio) {
    const base = audio.sampleRate / rate, stretch = new KeyLockStretcher(rate), src = { left: audio.left, right: audio.right ?? undefined, loop: o.loop, loopStart: 0, loopEnd: 0 };
    const step = o.loop ? audio.left.length / frames : base, tone = pitch * base;
    stretch.reset(0, tone);
    for (let i = 0; i < Math.min(frames, heard); i++) {
      stretch.tick(src, i * step, step, tone);
      out.left[i] = stretch.outL; right[i] = stretch.outR;
      if (i % SLICE === SLICE - 1) yield;
    }
  } else {
    const boom = kick(rate, pitch), snare = noiseHit(rate, random, 0.18, 18, 1200, 190, pitch), hat = noiseHit(rate, random, 0.05, 70, 6500, 0, pitch);
    const steps = Math.max(1, Math.round((frames / beat) * 4)), kind = o.sound.category;
    for (let s = 0; s < steps; s++) {
      const u = s / steps, at = s * (beat / 4), density = curveAt(o.sound, 'density', u, kind === 'fill' ? 0.9 : kind === 'buildup' ? u : 0.4);
      const every = density > 0.75 ? 1 : density > 0.45 ? 2 : 4;
      if (kind === 'buildup' || kind === 'fill') { if (s % every === 0) mix(out, snare, at, 0.25 + 0.35 * u); if (kind === 'fill' && s % 8 === 0) mix(out, boom, at, 0.6); }
      else {
        if (s % (kind === 'breakdown' ? 8 : 4) === 0) mix(out, boom, at, 0.6);
        if (s % 4 === 2) mix(out, hat, at, 0.25);
      }
    }
    yield;
    // Tonanteil: zwei leicht verstimmte Sägezähne plus Rauschen, durch die Verläufe geformt.
    const lpL = new Svf(rate, 0.8), lpR = new Svf(rate, 0.8), root = 110 * pitch;
    let a = random(), b = random();
    for (let i = 0; i < frames; i++) {
      const u = i / frames;
      if (i % 64 === 0) { const hz = 160 * 2 ** (6.6 * curveAt(o.sound, 'cutoff', u, 0.6)); lpL.set(hz); lpR.set(hz); }
      a = (a + (root * 1.003) / rate) % 1; b = (b + (root * 0.997) / rate) % 1;
      const noise = (random() * 2 - 1) * (kind === 'transition' ? 0.35 : 0.12), env = (kind === 'breakdown' ? 1 - 0.7 * u : 0.35 + 0.65 * u) * 0.22;
      out.left[i] += lpL.run((2 * a - 1) + noise).lp * env;
      right[i] += lpR.run((2 * b - 1) + noise).lp * env;
      if (i % SLICE === SLICE - 1) yield;
    }
  }
  // Echo, Zerre und Pegel aus den Verläufen; die Schleife schließt ohne Knacken an.
  const delay = Math.max(1, Math.round(beat * 0.75)), edge = Math.round(0.003 * rate);
  for (const c of [out.left, right]) {
    const dry = c.slice();
    for (let i = 0; i < frames; i++) {
      const u = i / frames, drive = 1 + 5 * curveAt(o.sound, 'drive', u, 0);
      const back = i >= delay ? dry[i - delay] * 0.6 + (i >= 2 * delay ? dry[i - 2 * delay] * 0.35 : 0) : 0;
      const x = dry[i] + back * curveAt(o.sound, 'space', u, 0);
      const gate = i < heard ? Math.min(1, (i + 1) / edge, (heard - i) / edge) : 0;
      c[i] = (drive > 1.001 ? Math.tanh(x * drive) / Math.tanh(drive) : x) * curveAt(o.sound, 'level', u, 1) * o.level * gate;
    }
    yield;
  }
  let peak = 0;
  for (let i = 0; i < frames; i++) peak = Math.max(peak, Math.abs(out.left[i]), Math.abs(right[i]));
  if (peak > 0.95) for (let i = 0; i < frames; i++) { out.left[i] *= 0.95 / peak; right[i] *= 0.95 / peak; }
  return { left: out.left, right, sampleRate: rate };
}

/** Rechnet einen Generator in Häppchen, ohne die Oberfläche zu blockieren. */
export async function runSliced<T>(work: Slice<T>, pause: () => Promise<void> = () => new Promise((r) => setTimeout(r, 0))): Promise<T> {
  let since = performance.now();
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
    if (performance.now() - since > 10) { await pause(); since = performance.now(); }
  }
}
