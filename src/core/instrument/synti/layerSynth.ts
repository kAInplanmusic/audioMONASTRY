/**
 * syntisamplerMONK · Schicht-Synth (eigene Rechnung)
 * =================================================
 * Mehrstimmiger Synth mit bis zu 4 Schichten je Note. Läuft im V2-Worklet und
 * wird von `SyntiBank` gerufen; `render` ist allokationsfrei.
 *
 * Steuergrößen (Hüllkurven, LFO, Matrix, Filter) laufen je Teilblock von
 * höchstens 16 Samples, Pegel werden darin linear geführt. Reicht die
 * Stimmenzahl nicht, weicht die leiseste losgelassene bzw. älteste Note mit
 * kurzer Blende – es gibt nie Aussetzer durch zu viele Stimmen.
 */
import { modRouteContribution } from '../../dsp/modMatrix';
import { FmVoice, sineCycles } from '../fmEngine';
import type { Dx7Patch } from '../fmEngine';
import { GrainBudget, GrainCloud, type GrainParams } from './grainCloud';
import { MAX_LAYERS, MAX_ROUTES, MOD_TARGETS, sanitizePatch, type SyntiLayer, type SyntiPatch } from './patch';
import { mipFor, readHermite, type SyntiSample } from './sampleData';
import { SHAPE_SAW, SHAPE_TRIANGLE, WAVE_FRAMES, TABLE_SIZE, shapeOffset, tableLevel, waveOffset } from './tables';

export const CONTROL_BLOCK = 16;
/** Klingende Noten; darüber hinaus gibt es Plätze zum Ausblenden verdrängter Noten. */
export const MAX_NOTES = 10;
const VOICE_SLOTS = MAX_NOTES + 4;
/** Obergrenze gleichzeitig gerechneter Schichten (schützt den Audio-Thread bei 4-Schicht-Klängen). */
const MAX_LAYER_VOICES = 32;
const MAX_UNISON = 7;
const TARGETS = MOD_TARGETS.length;

class Env {
  value = 0;
  /** 0 aus, 1 Attack, 2 Decay/Halten, 3 Release. */
  stage = 0;
  start(): void { this.stage = 1; }
  release(): void { if (this.stage !== 0) this.stage = 3; }
  /** Vorrücken um `sec`; Zeiten = Dauer bis −60 dB. */
  next(sec: number, a: number, d: number, s: number, r: number): number {
    if (this.stage === 1) {
      this.value += sec / a;
      if (this.value >= 1) { this.value = 1; this.stage = 2; }
    } else if (this.stage === 2) {
      this.value = s + (this.value - s) * Math.exp((-6.9 * sec) / d);
      if (s < 1e-4 && this.value < 1e-4) { this.value = 0; this.stage = 0; }
    } else if (this.stage === 3) {
      this.value *= Math.exp((-6.9 * sec) / r);
      if (this.value < 1e-4) { this.value = 0; this.stage = 0; }
    }
    return this.value;
  }
}

class LayerVoice {
  on = false;
  readonly amp = new Env();
  readonly filterEnv = new Env();
  readonly phase = new Float64Array(MAX_UNISON);
  subPhase = 0;
  /** Zustandsvariablen des Filters: 2 Stufen × 2 Integratoren × 2 Kanäle. */
  readonly z = new Float64Array(8);
  gainL = 0;
  gainR = 0;
  readonly fm: FmVoice;
  readonly grain: GrainCloud;
  samplePos = 0;
  sampleDone = false;
  constructor(sampleRate: number, grains: GrainBudget) {
    this.fm = new FmVoice(sampleRate);
    this.grain = new GrainCloud(sampleRate, grains);
  }
}

class Voice {
  active = false;
  held = false;
  note = 60;
  velocity = 1;
  serial = 0;
  random = 0;
  /** Gleitende Tonhöhe (Halbtöne) relativ zur Zielnote. */
  glide = 0;
  lfo1 = 0;
  lfo2 = 0;
  hold1 = 0;
  hold2 = 0;
  readonly mod = new Env();
  /** Ausblenden einer verdrängten Note (Faktor je Teilblock). */
  fade = 1;
  fading = false;
  /** Verbleibende Samples bis zum automatischen Loslassen (−1 = Taste entscheidet). */
  gateLeft = -1;
  readonly layers: LayerVoice[];
  constructor(sampleRate: number, grains: GrainBudget) {
    this.layers = Array.from({ length: MAX_LAYERS }, () => new LayerVoice(sampleRate, grains));
  }
}

/** Vorberechnete Unison-Lage einer Schicht. */
interface LayerSetup {
  layer: SyntiLayer;
  fm: Dx7Patch | null;
  sample: SyntiSample | null;
  ratio: Float64Array;
  left: Float64Array;
  right: Float64Array;
  grain: GrainParams;
  /** Der Rechenweg ist stereo (sonst einmal rechnen, zweimal ausgeben). */
  stereo: boolean;
}

export class LayerSynth {
  private readonly voices: Voice[];
  private patch: SyntiPatch = sanitizePatch({});
  private setups: LayerSetup[] = [];
  private tables: Float32Array | null = null;
  private serial = 0;
  private seed = 0x2f6e2b1;
  private readonly tmpL = new Float32Array(CONTROL_BLOCK);
  private readonly tmpR = new Float32Array(CONTROL_BLOCK);
  private readonly mods = new Float64Array(TARGETS);
  private lastNote = -1;
  private maxNotes = MAX_NOTES;

  constructor(private readonly sampleRate: number) {
    const grains = new GrainBudget();
    this.voices = Array.from({ length: VOICE_SLOTS }, () => new Voice(sampleRate, grains));
    this.setPatch(this.patch, [], []);
  }

  setTables(tables: Float32Array): void { this.tables = tables; }

  /** Neuer Klang (Nachricht, nie im Audioblock). Klingende Noten übernehmen ihn sofort. */
  setPatch(patch: SyntiPatch, fm: (Dx7Patch | null)[], samples: (SyntiSample | null)[]): void {
    this.patch = patch;
    this.setups = patch.layers.map((layer, i) => {
      const n = layer.unison;
      const ratio = new Float64Array(MAX_UNISON), left = new Float64Array(MAX_UNISON), right = new Float64Array(MAX_UNISON);
      for (let u = 0; u < n; u++) {
        const d = n > 1 ? (u / (n - 1)) * 2 - 1 : 0;
        ratio[u] = 2 ** ((d * layer.detune ** 1.5 * 60) / 1200);
        const pan = n > 1 ? (u % 2 ? -1 : 1) * Math.abs(d) * layer.spread : 0;
        left[u] = Math.sqrt((1 - pan) / n);
        right[u] = Math.sqrt((1 + pan) / n);
      }
      const osc = layer.source === 'va' || layer.source === 'wave';
      const sample = samples[i] ?? null;
      return {
        layer, fm: fm[i] ?? null, sample, ratio, left, right,
        grain: { position: layer.gPos, sizeMs: layer.gSize, density: layer.gDensity, spray: layer.gSpray, spread: layer.spread, freeze: layer.freeze },
        stereo: (osc && n > 1 && layer.spread > 0) || layer.source === 'grain' || (layer.source === 'sample' && !!sample?.right),
      };
    });
    const active = patch.layers.filter((l) => l.on).length;
    this.maxNotes = patch.mono ? 1 : Math.max(6, Math.min(MAX_NOTES, Math.floor(MAX_LAYER_VOICES / Math.max(1, active))));
    for (const v of this.voices) {
      for (let l = this.setups.length; l < MAX_LAYERS; l++) { v.layers[l].on = false; v.layers[l].grain.stop(); }
    }
  }

  get activeVoices(): number {
    let n = 0;
    for (let i = 0; i < this.voices.length; i++) if (this.voices[i].active) n++;
    return n;
  }

  private random(): number {
    let x = this.seed;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    this.seed = x;
    return (x >>> 0) / 4294967296;
  }

  /** `gateSamples` ≥ 0: Note löst sich nach dieser Dauer selbst (Sequenzer, Befehle). */
  noteOn(note: number, velocity: number, gateSamples = -1): void {
    if (!(note >= 0 && note <= 140)) return;
    const vel = velocity > 0 ? Math.min(1, velocity) : 0.8;
    // Gleiche Note noch einmal: die alte sauber ausblenden.
    let sounding = 0;
    let steal: Voice | null = null;
    let free: Voice | null = null;
    let legato: Voice | null = null;
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      if (!v.active) { free ??= v; continue; }
      if (v.fading) continue;
      if (this.patch.mono && v.held && this.patch.glide > 0) legato = v;
      if (v.note === note) { v.fading = true; continue; }
      sounding++;
      if (!steal || (steal.held && !v.held) || (steal.held === v.held && v.serial < steal.serial)) steal = v;
    }
    const from = this.lastNote;
    this.lastNote = note;
    if (legato && legato.note !== note) {
      // Mono mit Glide: Tonhöhe gleitet, die Hüllkurven laufen weiter.
      legato.glide += legato.note - note;
      legato.note = note;
      legato.velocity = vel;
      legato.gateLeft = gateSamples;
      legato.serial = ++this.serial;
      return;
    }
    if (sounding >= this.maxNotes && steal) steal.fading = true;
    if (!free) {
      free = steal;
      for (let i = 0; i < this.voices.length; i++) {
        const v = this.voices[i];
        if (v.fading && (!free || v.fade < free.fade)) free = v;
      }
    }
    if (free) this.startVoice(free, note, vel, gateSamples, from);
  }

  private startVoice(v: Voice, note: number, velocity: number, gate: number, from: number): void {
    v.active = true;
    v.held = true;
    v.note = note;
    v.velocity = velocity;
    v.serial = ++this.serial;
    v.random = this.random() * 2 - 1;
    v.glide = this.patch.glide > 0 && from >= 0 ? from - note : 0;
    v.lfo1 = 0; v.lfo2 = 0;
    v.hold1 = this.random() * 2 - 1; v.hold2 = this.random() * 2 - 1;
    v.mod.value = 0; v.mod.start();
    v.fade = 1;
    v.fading = false;
    v.gateLeft = gate;
    for (let l = 0; l < this.setups.length; l++) {
      const s = this.setups[l], lv = v.layers[l], layer = s.layer;
      lv.on = layer.on;
      if (!layer.on) continue;
      lv.amp.value = 0; lv.amp.start();
      lv.filterEnv.value = 0; lv.filterEnv.start();
      lv.z.fill(0);
      lv.gainL = 0; lv.gainR = 0;
      lv.subPhase = 0;
      for (let u = 0; u < MAX_UNISON; u++) lv.phase[u] = layer.unison > 1 ? this.random() : 0;
      lv.samplePos = 0;
      lv.sampleDone = false;
      if (layer.source === 'fm') {
        if (s.fm) lv.fm.start(s.fm, note + layer.octave * 12 + layer.semi, velocity); else lv.on = false;
      } else if (layer.source === 'grain') lv.grain.start((this.random() * 0x7fffffff) | 0);
      if ((layer.source === 'grain' || layer.source === 'sample') && !s.sample) lv.on = false;
    }
  }

  noteOff(note: number): void {
    for (let i = 0; i < this.voices.length; i++) {
      const v = this.voices[i];
      if (v.active && v.held && !v.fading && v.note === note) this.release(v);
    }
  }

  releaseAll(): void {
    for (let i = 0; i < this.voices.length; i++) if (this.voices[i].active && this.voices[i].held) this.release(this.voices[i]);
  }

  /** Harter Halt (STOP, Aus): 5-ms-Blende. */
  stopAll(): void {
    for (let i = 0; i < this.voices.length; i++) if (this.voices[i].active) this.voices[i].fading = true;
  }

  private release(v: Voice): void {
    v.held = false;
    v.gateLeft = -1;
    for (let l = 0; l < MAX_LAYERS; l++) {
      const lv = v.layers[l];
      lv.amp.release();
      lv.filterEnv.release();
      lv.fm.release();
    }
    v.mod.release();
  }

  /** Mischt alle Noten in `outL/outR[from..to)`. */
  render(outL: Float32Array, outR: Float32Array, from: number, to: number): void {
    for (let start = from; start < to; start += CONTROL_BLOCK) {
      const n = Math.min(CONTROL_BLOCK, to - start);
      for (let i = 0; i < this.voices.length; i++) {
        const v = this.voices[i];
        if (v.active) this.renderVoice(v, outL, outR, start, n);
      }
    }
  }

  private lfo(shape: number, phase: number, hold: number): number {
    switch (shape) {
      case 1: return phase < 0.25 ? 4 * phase : phase < 0.75 ? 2 - 4 * phase : 4 * phase - 4;
      case 2: return 1 - 2 * phase;
      case 3: return phase < 0.5 ? 1 : -1;
      case 4: return hold;
      default: return sineCycles(phase);
    }
  }

  private renderVoice(v: Voice, outL: Float32Array, outR: Float32Array, at: number, n: number): void {
    const p = this.patch;
    const sec = n / this.sampleRate;
    if (v.gateLeft >= 0) {
      v.gateLeft -= n;
      if (v.gateLeft < 0) this.release(v);
    }
    // LFOs der Note
    v.lfo1 += p.lfo1Rate * sec;
    if (v.lfo1 >= 1) { v.lfo1 -= Math.floor(v.lfo1); v.hold1 = this.random() * 2 - 1; }
    v.lfo2 += p.lfo2Rate * sec;
    if (v.lfo2 >= 1) { v.lfo2 -= Math.floor(v.lfo2); v.hold2 = this.random() * 2 - 1; }
    const l1 = this.lfo(p.lfo1Shape, v.lfo1, v.hold1);
    const l2 = this.lfo(p.lfo2Shape, v.lfo2, v.hold2);
    const modEnv = v.mod.next(sec, p.modA, p.modD, 0, p.modD);
    if (v.glide !== 0) {
      v.glide *= Math.exp((-4.6 * sec) / Math.max(0.005, p.glide));
      if (Math.abs(v.glide) < 0.002) v.glide = 0;
    }
    if (v.fading) v.fade -= n / (0.005 * this.sampleRate);
    let alive = false;
    for (let l = 0; l < this.setups.length; l++) {
      const lv = v.layers[l];
      if (!lv.on) continue;
      if (this.renderLayer(v, lv, this.setups[l], l1, l2, modEnv, sec, outL, outR, at, n)) alive = true;
      else { lv.on = false; lv.grain.stop(); }
    }
    if (!alive || v.fade <= 0) {
      v.active = false; v.held = false;
      for (let l = 0; l < MAX_LAYERS; l++) v.layers[l].grain.stop();
    }
  }

  private renderLayer(v: Voice, lv: LayerVoice, s: LayerSetup, l1: number, l2: number, modEnv: number, sec: number,
    outL: Float32Array, outR: Float32Array, at: number, n: number): boolean {
    const layer = s.layer, mods = this.mods;
    const fEnv = lv.filterEnv.next(sec, layer.fA, layer.fD, layer.fS, layer.fR);
    mods.fill(0);
    const routes = this.patch.routes;
    for (let r = 0; r < MAX_ROUTES; r++) {
      const route = routes[r];
      if (route.source === 0 || route.depth === 0) continue;
      let x: number;
      switch (route.source) {
        case 1: x = l1; break;
        case 2: x = l2; break;
        case 3: x = modEnv; break;
        case 4: x = fEnv; break;
        case 5: x = v.velocity; break;
        case 6: x = (v.note - 60) / 48; break;
        default: x = v.random;
      }
      mods[route.target] += modRouteContribution(x, route.depth);
    }
    const fm = layer.source === 'fm';
    const env = fm ? 1 : lv.amp.next(sec, layer.aA, layer.aD, layer.aS, layer.aR);
    if (fm ? !lv.fm.active : lv.amp.stage === 0 || lv.sampleDone) return false;
    const tmpL = this.tmpL, tmpR = this.tmpR;
    // Tonhöhe: Matrix ±2 Oktaven bei voller Tiefe.
    const bend = layer.fine / 100 + v.glide + mods[0] * 24;
    const semis = v.note + layer.octave * 12 + layer.semi + bend;
    const inc = Math.min(0.45, (440 * 2 ** ((semis - 69) / 12)) / this.sampleRate);
    const stereo = s.stereo;
    switch (layer.source) {
      case 'va': this.renderShape(lv, s, inc, mods[2], n); break;
      case 'wave': this.renderWave(lv, s, inc, mods[2], n); break;
      case 'fm': lv.fm.render(tmpL, 0, n, 2 ** (bend / 12), Math.max(0, layer.fmIndex + mods[5] * 2)); break;
      case 'grain': {
        const pos = layer.gPos + mods[6];
        s.grain.position = pos - Math.floor(pos);
        lv.grain.render(tmpL, tmpR, n, s.sample!, s.grain, 2 ** ((semis - 60 + layer.gPitch) / 12));
        break;
      }
      default: this.renderSample(lv, s, 2 ** ((semis - 60) / 12), n);
    }
    if (layer.sub > 0 && (layer.source === 'va' || layer.source === 'wave')) {
      let ph = lv.subPhase;
      for (let i = 0; i < n; i++) {
        ph += inc * 0.5;
        const y = sineCycles(ph) * layer.sub * 0.7;
        tmpL[i] += y;
        if (stereo) tmpR[i] += y;
      }
      lv.subPhase = ph - Math.floor(ph);
    }
    if (layer.noise > 0 && !fm) {
      const g = layer.noise * 0.8;
      for (let i = 0; i < n; i++) {
        const y = (this.random() * 2 - 1) * g;
        tmpL[i] += y;
        if (stereo) tmpR[i] += y;
      }
    }
    if (layer.filter > 0) this.filter(lv, layer, fEnv, v.note, mods[1], mods[7], stereo, n);
    // Pegel und Panorama (gleiche Leistung), linear geführt.
    const dyn = 1 - layer.vel * (1 - v.velocity);
    const g = env * dyn * dyn * layer.level * Math.max(0, 1 + mods[3]) * Math.max(0, v.fade) * 0.42;
    const pan = Math.max(-1, Math.min(1, layer.pan + mods[4]));
    const targetL = g * Math.sqrt(1 - pan), targetR = g * Math.sqrt(1 + pan);
    let gl = lv.gainL, gr = lv.gainR;
    const dl = (targetL - gl) / n, dr = (targetR - gr) / n;
    const right = stereo ? tmpR : tmpL;
    for (let i = 0; i < n; i++) {
      gl += dl; gr += dr;
      outL[at + i] += tmpL[i] * gl;
      outR[at + i] += right[i] * gr;
    }
    lv.gainL = targetL; lv.gainR = targetR;
    return true;
  }

  private renderShape(lv: LayerVoice, s: LayerSetup, inc: number, morph: number, n: number): void {
    const { tmpL, tmpR } = this;
    for (let i = 0; i < n; i++) { tmpL[i] = 0; tmpR[i] = 0; }
    const t = this.tables, layer = s.layer;
    const shape = layer.shape;
    if (!t && shape !== 0) return;
    const pw = Math.max(0.02, Math.min(0.98, layer.pw + morph * 0.5));
    for (let u = 0; u < layer.unison; u++) {
      const step = inc * s.ratio[u];
      const gl = s.left[u], gr = s.right[u];
      let ph = lv.phase[u];
      if (shape === 0) {
        for (let i = 0; i < n; i++) {
          ph += step;
          const y = sineCycles(ph) * 0.707;
          tmpL[i] += y * gl; tmpR[i] += y * gr;
        }
        lv.phase[u] = ph - Math.floor(ph);
        continue;
      }
      const base = shapeOffset(shape === 1 ? SHAPE_TRIANGLE : SHAPE_SAW, tableLevel(step));
      if (shape !== 3) {
        // Zwei Unison-Stimmen je Durchgang sparen die Hälfte der Speicherzugriffe.
        if (u + 1 < layer.unison) {
          const step2 = inc * s.ratio[u + 1];
          this.scanPair(lv, s, u, step, step2, base, shapeOffset(shape === 1 ? SHAPE_TRIANGLE : SHAPE_SAW, tableLevel(step2)), n);
          u++;
          continue;
        }
        const add = step * TABLE_SIZE;
        let x = ph * TABLE_SIZE;
        for (let i = 0; i < n; i++) {
          x += add;
          if (x >= TABLE_SIZE) x -= TABLE_SIZE;
          const k = x | 0, a = t![base + k];
          const y = a + (t![base + k + 1] - a) * (x - k);
          tmpL[i] += y * gl; tmpR[i] += y * gr;
        }
        lv.phase[u] = x / TABLE_SIZE;
        continue;
      }
      for (let i = 0; i < n; i++) {
        ph += step;
        if (ph >= 1) ph -= 1;
        const x = ph * TABLE_SIZE;
        const k = x | 0;
        const a = t![base + k];
        let q = ph + pw;
        if (q >= 1) q -= 1;
        const x2 = q * TABLE_SIZE;
        const k2 = x2 | 0;
        const b = t![base + k2];
        const y = (a + (t![base + k + 1] - a) * (x - k) - (b + (t![base + k2 + 1] - b) * (x2 - k2))) * 0.9;
        tmpL[i] += y * gl; tmpR[i] += y * gr;
      }
      lv.phase[u] = ph;
    }
  }

  /** Unison-Stimmen `u` und `u + 1` einer festen Wellenform. */
  private scanPair(lv: LayerVoice, s: LayerSetup, u: number, stepA: number, stepB: number, baseA: number, baseB: number, n: number): void {
    const { tmpL, tmpR } = this, t = this.tables!;
    const la = s.left[u], ra = s.right[u], lb = s.left[u + 1], rb = s.right[u + 1];
    const addA = stepA * TABLE_SIZE, addB = stepB * TABLE_SIZE;
    let xa = lv.phase[u] * TABLE_SIZE, xb = lv.phase[u + 1] * TABLE_SIZE;
    for (let i = 0; i < n; i++) {
      xa += addA; if (xa >= TABLE_SIZE) xa -= TABLE_SIZE;
      xb += addB; if (xb >= TABLE_SIZE) xb -= TABLE_SIZE;
      const ka = xa | 0, kb = xb | 0, a = t[baseA + ka], b = t[baseB + kb];
      const ya = a + (t[baseA + ka + 1] - a) * (xa - ka), yb = b + (t[baseB + kb + 1] - b) * (xb - kb);
      tmpL[i] += ya * la + yb * lb;
      tmpR[i] += ya * ra + yb * rb;
    }
    lv.phase[u] = xa / TABLE_SIZE; lv.phase[u + 1] = xb / TABLE_SIZE;
  }

  private renderWave(lv: LayerVoice, s: LayerSetup, inc: number, mod: number, n: number): void {
    const { tmpL, tmpR } = this;
    for (let i = 0; i < n; i++) { tmpL[i] = 0; tmpR[i] = 0; }
    const t = this.tables, layer = s.layer;
    if (!t) return;
    const pos = Math.max(0, Math.min(1, layer.morph + mod)) * (WAVE_FRAMES - 1);
    const frame = Math.min(WAVE_FRAMES - 2, Math.floor(pos));
    const mix = pos - frame;
    for (let u = 0; u < layer.unison; u++) {
      const step = inc * s.ratio[u];
      const gl = s.left[u], gr = s.right[u];
      const level = tableLevel(step);
      const a0 = waveOffset(layer.wave, frame, level), b0 = waveOffset(layer.wave, frame + 1, level);
      let ph = lv.phase[u];
      for (let i = 0; i < n; i++) {
        ph += step;
        if (ph >= 1) ph -= 1;
        const x = ph * TABLE_SIZE;
        const k = x | 0;
        const f = x - k;
        // Erst zwischen den Bildern, dann zwischen den Tabellenwerten (gleiches Ergebnis).
        const p = t[a0 + k], q = t[a0 + k + 1];
        const c = p + (t[b0 + k] - p) * mix;
        const y = c + (q + (t[b0 + k + 1] - q) * mix - c) * f;
        tmpL[i] += y * gl; tmpR[i] += y * gr;
      }
      lv.phase[u] = ph;
    }
  }

  /** Klang des Nutzers, Grundton C4; endlos mit Überblendung oder einmal. */
  private renderSample(lv: LayerVoice, s: LayerSetup, ratio: number, n: number): void {
    const { tmpL, tmpR } = this;
    const sample = s.sample!;
    const step = ratio * (sample.sampleRate / this.sampleRate);
    const level = mipFor(sample, step);
    const scale = 1 / 2 ** level;
    const dl = sample.left[level], dr = sample.right ? sample.right[level] : dl;
    const length = sample.left[0].length;
    const cross = Math.min(length * 0.25, 0.03 * sample.sampleRate);
    let pos = lv.samplePos;
    for (let i = 0; i < n; i++) {
      if (pos >= length) {
        if (!s.layer.loop) { tmpL[i] = 0; tmpR[i] = 0; lv.sampleDone = true; continue; }
        pos -= length - cross;
      }
      let l = readHermite(dl, pos * scale), r = readHermite(dr, pos * scale);
      if (s.layer.loop && pos > length - cross) {
        const x = (pos - (length - cross)) / cross;
        const back = (pos - (length - cross)) * scale;
        l = l * (1 - x) + readHermite(dl, back) * x;
        r = r * (1 - x) + readHermite(dr, back) * x;
      }
      tmpL[i] = l; tmpR[i] = r;
      pos += step;
    }
    lv.samplePos = pos;
  }

  /** Zustandsvariablen-Filter (trapezförmig integriert), 12 bzw. 24 dB/Okt. */
  private filter(lv: LayerVoice, layer: SyntiLayer, env: number, note: number, mod: number, modReso: number, stereo: boolean, n: number): void {
    const oct = layer.envAmt * env * 6 + layer.key * (note - 60) / 12 + mod * 5;
    const hz = Math.max(16, Math.min(this.sampleRate * 0.47, layer.cutoff * 2 ** oct));
    const g = Math.tan((Math.PI * hz) / this.sampleRate);
    const reso = Math.max(0, Math.min(1, layer.reso + modReso));
    const type = layer.filter;
    const k = type === 2 ? 1.85 - 1.8 * reso : 1.414 - 1.36 * reso;
    const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
    // Zweite Stufe des 24-dB-Tiefpasses ohne Resonanz.
    const kb = 0.9;
    const b1 = 1 / (1 + g * (g + kb)), b2 = g * b1, b3 = g * b2;
    // Resonanz hebt die Umgebung der Eckfrequenz an; Pegelausgleich hält die Spitze im Rahmen.
    const comp = 1 / (1 + reso * reso * 1.2);
    const z = lv.z;
    for (let ch = 0; ch < (stereo ? 2 : 1); ch++) {
      const buf = ch === 0 ? this.tmpL : this.tmpR;
      const o = ch * 4;
      let s1 = z[o], s2 = z[o + 1], s3 = z[o + 2], s4 = z[o + 3];
      for (let i = 0; i < n; i++) {
        const x = buf[i];
        const v3 = x - s2;
        const v1 = a1 * s1 + a2 * v3;
        const v2 = s2 + a2 * s1 + a3 * v3;
        s1 = 2 * v1 - s1; s2 = 2 * v2 - s2;
        let y: number;
        if (type === 1) y = v2;
        else if (type === 2) {
          const w3 = v2 - s4;
          const w1 = b1 * s3 + b2 * w3;
          const w2 = s4 + b2 * s3 + b3 * w3;
          s3 = 2 * w1 - s3; s4 = 2 * w2 - s4;
          y = w2;
        } else if (type === 3) y = x - k * v1 - v2;
        else if (type === 4) y = v1 * k;
        else y = x - k * v1;
        buf[i] = y * comp;
      }
      // Denormale vermeiden.
      z[o] = Math.abs(s1) < 1e-18 ? 0 : s1; z[o + 1] = Math.abs(s2) < 1e-18 ? 0 : s2;
      z[o + 2] = Math.abs(s3) < 1e-18 ? 0 : s3; z[o + 3] = Math.abs(s4) < 1e-18 ? 0 : s4;
    }
  }
}
