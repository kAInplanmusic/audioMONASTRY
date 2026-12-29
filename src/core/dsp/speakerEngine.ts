/**
 * Lautsprecher-Ausgang (dspMONK `output`): Stereo-Main → bis zu 8 Endstufenkanäle
 * ==============================================================================
 * Raumkorrektur (FIR) → Loudness → Lautstärke → Matrix → je Kanal Weiche, PEQ, FIR, Laufzeit,
 * Pegel/Polarität, Limiter. Läuft im AudioWorklet des PA-Geräts.
 *
 * Schutz der Chassis: Änderungen an Weiche oder FIR schalten nur im Stummen um, und die neuen
 * Filter sind vorher eingeschwungen. Ein Kanal gibt nie ungefiltertes Signal aus, auch nicht
 * kurz. Alles andere gleitet. `process()` ist allokationsfrei; `configure()` darf rechnen.
 */
import { LIVE_FIR_BLOCK, LiveFir } from './liveFir';
import { FilterBank } from './filterBank';
import { crossoverSections, linearPhaseFir, linearPhaseTaps } from './crossover';
import { loudnessGains, SPEAKER_CHANNEL_RANGES, SPEAKER_LIMIT_OFF_DB, SPEAKER_MAX_CHANNELS, SPEAKER_MAX_PEQ, speakerFirIds, type SpeakerChannel, type SpeakerSettings } from './speakerSettings';

const FADE_SEC = 0.01;
const GLIDE_SEC = 0.01;
const LIMIT_RELEASE_SEC = 0.1;
const db = (v: number): number => 10 ** (v / 20);
/** Koeffizienten je FIR-Datei, bereits auf die Geräterate umgerechnet. */
export type FirBank = ReadonlyMap<string, readonly Float32Array[]>;

class Lane {
  readonly peq: FilterBank;
  sections: Float64Array[] = [];
  z = new Float64Array(0);
  linear: LiveFir | null = null;
  fir: LiveFir | null = null;
  readonly line: Float32Array;
  write = 0;
  delay = 0; delayFrom = 0; delayMix = 1;
  l = 0; r = 0; gain = 0;
  env = 1;
  constructor(sampleRate: number, readonly set: { l: number; r: number; gain: number; limit: number; delay: number }) {
    this.peq = new FilterBank(sampleRate, SPEAKER_MAX_PEQ, 1);
    let size = 1;
    while (size < Math.ceil((SPEAKER_CHANNEL_RANGES.delay[1] / 1000) * sampleRate) + linearPhaseTaps(sampleRate) / 2 + 2) size *= 2;
    this.line = new Float32Array(size);
  }
}

const target = (c: SpeakerChannel, sampleRate: number, base: number) => ({
  l: c.l, r: c.r, gain: c.mute ? 0 : db(c.gain) * (c.invert ? -1 : 1), limit: c.limit >= SPEAKER_LIMIT_OFF_DB ? 0 : db(c.limit), delay: Math.round((c.delay / 1000) * sampleRate) + base,
});
/** Teile, die nur im Stummen wechseln dürfen. */
const structure = (s: SpeakerSettings): string => JSON.stringify([s.on, s.linear, s.room, s.out.map((c) => [c.hp, c.hp === 'off' ? 0 : c.hpHz, c.lp, c.lp === 'off' ? 0 : c.lpHz, c.fir])]);

export class SpeakerEngine {
  private lanes: Lane[] = [];
  private room: LiveFir[] = [];
  private readonly loud: FilterBank;
  private volume = 0; private volumeTarget = 0;
  private key = '';
  private pending: (() => void) | null = null;
  /** Vor dem Umschalten blendet der Ausgang aus, danach das Signal am Eingang ein: so knackt auch kein FIR nach. */
  private fade = 0;
  private feed = 0;
  private readonly inL: Float32Array; private readonly inR: Float32Array;
  private readonly a: Float32Array; private readonly b: Float32Array;
  private readonly stereo: Float32Array[];
  private readonly mono: Float32Array[];
  private readonly fadeStep: number; private readonly glide: number; private readonly release: number;
  /** Zusatzlatenz aller Kanäle durch linearphasige Weichen. */
  latencySamples = 0;

  constructor(readonly sampleRate: number) {
    const maxFrames = LIVE_FIR_BLOCK;
    this.loud = new FilterBank(sampleRate, 2, 2);
    this.inL = new Float32Array(maxFrames); this.inR = new Float32Array(maxFrames);
    this.a = new Float32Array(maxFrames); this.b = new Float32Array(maxFrames);
    this.stereo = [this.inL, this.inR]; this.mono = [this.a];
    this.fadeStep = 1 / (FADE_SEC * sampleRate);
    this.glide = 1 - Math.exp(-1 / (GLIDE_SEC * sampleRate));
    this.release = Math.exp(-1 / (LIMIT_RELEASE_SEC * sampleRate));
  }

  /** Neuer Stand; `firs` muss alle benutzten Dateien enthalten, sonst wirft es und der alte Stand läuft weiter. */
  configure(s: SpeakerSettings, firs: FirBank): void {
    const key = structure(s);
    if (key === this.key) {
      const apply = this.pending;
      // Läuft gerade eine Umschaltung, gilt der neue Stand direkt danach.
      if (apply) this.pending = () => { apply(); this.update(s); }; else this.update(s);
      return;
    }
    for (const id of speakerFirIds(s)) if (!firs.get(id)?.length) throw new Error(`FIR ${id} fehlt`);
    this.key = key;
    // Gerechnet wird erst im Stummen: der Aufbau langer FIRs kann einen Tonblock lang dauern.
    this.pending = () => {
      this.lanes = this.build(s, firs); this.room = s.room ? this.roomFir(s.room, firs) : []; this.latencySamples = s.linear ? linearPhaseTaps(this.sampleRate) / 2 : 0;
      this.update(s);
    };
    if (this.fade === 0) this.swap();
  }

  private roomFir(id: string, firs: FirBank): LiveFir[] {
    const ir = firs.get(id)!;
    return [new LiveFir(ir[0], 3), new LiveFir(ir[1] ?? ir[0], 7)];
  }

  private build(s: SpeakerSettings, firs: FirBank): Lane[] {
    const sr = this.sampleRate, half = s.linear ? linearPhaseTaps(sr) / 2 : 0;
    return s.out.slice(0, SPEAKER_MAX_CHANNELS).map((c, index) => {
      const sections = [...crossoverSections('highpass', c.hp, c.hpHz, sr), ...crossoverSections('lowpass', c.lp, c.lpHz, sr)];
      const linear = s.linear && sections.length > 0;
      // Kanäle ohne Weiche warten genauso lange wie die linearphasigen.
      const lane = new Lane(sr, target(c, sr, linear ? 0 : half));
      if (linear) lane.linear = new LiveFir(linearPhaseFir(sections, sr), index);
      else { lane.sections = sections; lane.z = new Float64Array(sections.length * 2); }
      if (c.fir) {
        const ir = firs.get(c.fir.id)!;
        lane.fir = new LiveFir(ir[c.fir.ch] ?? ir[0], index + 4);
      }
      lane.l = lane.set.l; lane.r = lane.set.r; lane.gain = lane.set.gain; lane.delay = lane.set.delay;
      // PEQ einschwingen lassen, solange noch nichts hörbar ist.
      lane.peq.configure(c.peq, true);
      const silence = [new Float32Array(LIVE_FIR_BLOCK)];
      for (let n = 0; n < sr * 0.15; n += LIVE_FIR_BLOCK) lane.peq.process(silence, LIVE_FIR_BLOCK);
      return lane;
    });
  }

  private update(s: SpeakerSettings): void {
    const gains = loudnessGains(s);
    this.volumeTarget = db(s.volume);
    this.loud.configure([{ type: 'lowshelf', freq: 70, gain: gains.bass, q: 0.7 }, { type: 'highshelf', freq: 3500, gain: gains.treble, q: 0.7 }], true);
    s.out.forEach((c, i) => {
      const lane = this.lanes[i];
      if (!lane) return;
      Object.assign(lane.set, target(c, this.sampleRate, s.linear && !lane.linear ? linearPhaseTaps(this.sampleRate) / 2 : 0));
      lane.peq.configure(c.peq, true);
    });
  }

  private swap(): void {
    this.pending?.();
    this.pending = null;
    this.volume = this.volumeTarget;
    this.fade = 1; this.feed = 0;
  }

  /** Höchstens `LIVE_FIR_BLOCK` Samples, mit FIR genau so viele. `outs`: ein Puffer je Gerätekanal; Kanäle ohne Einstellung bleiben still. */
  process(left: Float32Array, right: Float32Array, outs: readonly Float32Array[], frames: number): void {
    const { inL, inR, a, b } = this;
    let feed = this.feed;
    for (let i = 0; i < frames; i++) { if (feed < 1) feed = Math.min(1, feed + this.fadeStep); a[i] = left[i] * feed; b[i] = right[i] * feed; }
    this.feed = feed;
    if (this.room.length) { this.room[0].process(a); this.room[1].process(b); }
    inL.set(a); inR.set(b);
    this.loud.process(this.stereo, frames);
    let volume = this.volume;
    for (let i = 0; i < frames; i++) { volume += (this.volumeTarget - volume) * this.glide; inL[i] *= volume; inR[i] *= volume; }
    this.volume = volume;
    const fade0 = this.fade, step = this.pending ? -this.fadeStep : 0;
    for (let k = 0; k < outs.length; k++) {
      const lane = this.lanes[k], out = outs[k];
      if (!lane) { out.fill(0, 0, frames); continue; }
      const set = lane.set, g = this.glide;
      let { l, r } = lane;
      for (let i = 0; i < frames; i++) { l += (set.l - l) * g; r += (set.r - r) * g; a[i] = inL[i] * l + inR[i] * r; }
      lane.l = l; lane.r = r;
      if (lane.linear) lane.linear.process(a); else cascade(lane.sections, lane.z, a, frames);
      lane.peq.process(this.mono, frames);
      if (lane.fir) lane.fir.process(a);
      this.delayLine(lane, a, frames);
      let { gain, env } = lane, fade = fade0;
      const limit = set.limit;
      for (let i = 0; i < frames; i++) {
        gain += (set.gain - gain) * g;
        let y = a[i] * gain;
        if (limit > 0) {
          const peak = Math.abs(y), need = peak > limit ? limit / peak : 1;
          env = need < env ? need : 1 - (1 - env) * this.release;
          if (env > need) env = need;
          y *= env;
        }
        fade += step; if (fade < 0) fade = 0;
        out[i] = y * fade;
      }
      lane.gain = gain; lane.env = limit > 0 ? env : 1;
    }
    this.fade = Math.max(0, fade0 + step * frames);
    if (this.pending && this.fade === 0) this.swap();
  }

  /** Laufzeit in ganzen Samples; ein neuer Wert wird übergeblendet. */
  private delayLine(lane: Lane, buf: Float32Array, frames: number): void {
    const { line } = lane, mask = line.length - 1;
    if (lane.delayMix === 1 && lane.set.delay !== lane.delay) { lane.delayFrom = lane.delay; lane.delay = lane.set.delay; lane.delayMix = 0; }
    for (let i = 0; i < frames; i++) {
      const w = lane.write;
      line[w] = buf[i];
      let y = line[(w - lane.delay) & mask];
      if (lane.delayMix < 1) {
        lane.delayMix = Math.min(1, lane.delayMix + this.fadeStep);
        y = y * lane.delayMix + line[(w - lane.delayFrom) & mask] * (1 - lane.delayMix);
      }
      buf[i] = y;
      lane.write = (w + 1) & mask;
    }
  }
}

function cascade(sections: readonly Float64Array[], z: Float64Array, buf: Float32Array, frames: number): void {
  for (let k = 0; k < sections.length; k++) {
    const c = sections[k], b0 = c[0], b1 = c[1], b2 = c[2], a1 = c[3], a2 = c[4], o = k * 2;
    let z1 = z[o], z2 = z[o + 1];
    for (let i = 0; i < frames; i++) {
      const x = buf[i], y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y;
      buf[i] = y;
    }
    z[o] = Math.abs(z1) > 1e-20 && Math.abs(z1) < 1e6 ? z1 : 0; z[o + 1] = Math.abs(z2) > 1e-20 && Math.abs(z2) < 1e6 ? z2 : 0;
  }
}
