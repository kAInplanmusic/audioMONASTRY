/**
 * Mastering-Kette (Betreiber 2026-12-29) – EINE Rechnung für Backend-Main, Monitor und Export
 * ==========================================================================================
 * EQ/Filter → Sättigung + Exciter → Multiband-Kompressor → Bus-Kompressor → Stereobild → Limiter.
 * masterMONK nutzt sie mit dem 15-Band-EQ (sein Limiter ist die True-Peak-Stufe dahinter, hier nur
 * die Anhebung davor), dspMONK mit freien Filtern und eigenem Limiter.
 *
 * Jede Stufe blendet über 5 ms ein und aus; aus = keine Rechnung, bitgleich. Alle Filter sind
 * minimalphasig. Einzige Latenz: Oversampling der Sättigung (3 Samples), nur solange sie an ist.
 * Allokationsfrei im Block; `configure` rechnet nur bei neuem Einstellungsobjekt.
 */
import { compressorCurveDb, smoothingCoefficient, toDb } from './dynamicsMath';
import { FilterBank } from './filterBank';
import { MASTER_EQ_BAND_COUNT } from '../../../shared/eqBands';
import { STEREO_MONO_OFF_HZ, suiteSettings, type SuiteSettings } from './masterSuiteSettings';
import { Oversampler, type SampleShaper } from './oversampling';

type Block = Float32Array | Float64Array;
const SWITCH_SEC = 0.005;
const GLIDE_SEC = 0.02;
const DB_TO_LN = Math.LN10 / 20;
const FLOOR_DB = 1e-6;
/** Versatz des Tiefenanteils (Stereobild). Nur im Seitensignal, Mono bleibt unverändert. */
const DEPTH_DELAY_SEC = 0.013;
const DEPTH_LEVEL = 0.5;
const DEPTH_CUT_HZ = 250;
const BANDS = 3;
const MAX_RATE = 192000;

/** Lineare Ein-/Ausblendung einer Stufe. */
class Fade {
  value = 0;
  constructor(private readonly step: number) {}
  next(on: boolean): number {
    this.value = on ? Math.min(1, this.value + this.step) : Math.max(0, this.value - this.step);
    return this.value;
  }
}

/** Sättigung: weich begrenzend, 0 dB Drive = exakt Durchgang; `tube` gibt gerade Obertöne dazu. */
class SaturationShaper implements SampleShaper {
  private k = 0; private bias = 0; private offset = 0; private norm = 1; private level = 1; private mix = 0;
  set(driveDb: number, mix: number, tube: boolean): void {
    const k = Math.pow(10, driveDb / 20) - 1;
    this.k = k; this.mix = mix;
    if (k < 1e-6) return;
    this.bias = tube ? (0.4 * k) / (1 + k) : 0;
    this.offset = Math.tanh(this.bias);
    this.norm = 1 / (k * (1 - this.offset * this.offset));
    // Ausgleich: leise Anteile lauter, Spitzen leiser – der Pegel bleibt etwa gleich.
    this.level = Math.sqrt(k / Math.tanh(k));
  }
  shape(x: number): number {
    if (this.k < 1e-6) return x;
    const y = (Math.tanh(this.k * x + this.bias) - this.offset) * this.norm * this.level;
    return x + (y - x) * this.mix;
  }
}

/** Exciter: nur die neu entstandenen Obertöne des Höhenanteils. */
class ExciterShaper implements SampleShaper {
  private static readonly K = 8;
  private static readonly B = 0.35;
  private readonly offset = Math.tanh(ExciterShaper.B);
  private readonly norm = 1 / (ExciterShaper.K * (1 - this.offset * this.offset));
  shape(x: number): number { return (Math.tanh(ExciterShaper.K * x + ExciterShaper.B) - this.offset) * this.norm - x; }
}

/** Hüllkurve wie in `sourceDynamics`: Spitze hält mit Release, Reduktion folgt mit Attack. */
class Reduction {
  private peakDb = 0;
  private grDb = 0;
  private attack = 1;
  private release = 1;
  setTimes(attackMs: number, releaseMs: number, rate: number): void {
    this.attack = smoothingCoefficient(attackMs / 1000, rate);
    this.release = smoothingCoefficient(releaseMs / 1000, rate);
  }
  next(peak: number, threshold: number, ratio: number, knee: number): number {
    const level = toDb(peak);
    const want = level > threshold - knee / 2 ? Math.max(0, level - compressorCurveDb(level, threshold, ratio, knee)) : 0;
    const relaxed = this.peakDb + this.release * (want - this.peakDb);
    this.peakDb = want > relaxed ? want : relaxed < FLOOR_DB ? 0 : relaxed;
    this.grDb += this.attack * (this.peakDb - this.grDb);
    if (this.grDb < FLOOR_DB) this.grDb = 0;
    return this.grDb;
  }
  reset(): void { this.peakDb = 0; this.grDb = 0; }
}

export interface SuiteReport { compDb: number; bandDb: [number, number, number]; limiterDb: number }

export class MasterSuiteStage {
  /** Größte Pegelreduktion je Stufe seit dem letzten `clearReport` (dB, ≥ 0). */
  readonly report: SuiteReport = { compDb: 0, bandDb: [0, 0, 0], limiterDb: 0 };
  private readonly bank: FilterBank;
  private readonly satShaper = new SaturationShaper();
  private readonly excShaper = new ExciterShaper();
  private readonly satOs: Oversampler;
  private readonly excOs: Oversampler;
  private readonly dc: Float64Array;
  private readonly excHp: Float64Array;
  private readonly xover: Float64Array;
  private readonly bandReduction = Array.from({ length: BANDS }, () => new Reduction());
  private readonly busReduction = new Reduction();
  private readonly sideHp = new Float64Array(2);
  private readonly delay = new Float32Array(Math.ceil(MAX_RATE * DEPTH_DELAY_SEC) + 1);
  private delayPos = 0;
  private depthLp = 0;
  private limiterGr = 0;
  private settings: SuiteSettings = suiteSettings(null);
  private lastRaw: unknown = null;
  private lastActive = false;
  private active = false;
  private rate = 0;
  private glide = 1;
  // Gleitende Regler.
  private drive = 0; private satMix = 1; private exc = 0; private makeup = 0; private busMix = 1;
  private readonly bandGain = new Float64Array(BANDS);
  private width = 1; private mono = 0; private depth = 0; private lift = 0;
  private satFade!: Fade; private mbFade!: Fade; private compFade!: Fade; private stereoFade!: Fade; private limFade!: Fade;

  constructor(sampleRate: number, private readonly maxChannels = 2, maxFilters: number = MASTER_EQ_BAND_COUNT) {
    this.bank = new FilterBank(sampleRate, maxFilters, maxChannels);
    this.satOs = new Oversampler(2, 'minimum', maxChannels);
    this.excOs = new Oversampler(2, 'minimum', maxChannels);
    this.dc = new Float64Array(maxChannels);
    this.excHp = new Float64Array(maxChannels * 4);
    this.xover = new Float64Array(maxChannels * 10);
    this.setSampleRate(sampleRate);
  }

  setSampleRate(sampleRate: number): void {
    if (sampleRate === this.rate) return;
    this.rate = sampleRate;
    this.glide = smoothingCoefficient(GLIDE_SEC, sampleRate);
    const step = 1 / Math.max(1, Math.round(SWITCH_SEC * sampleRate));
    this.satFade = new Fade(step); this.mbFade = new Fade(step); this.compFade = new Fade(step);
    this.stereoFade = new Fade(step); this.limFade = new Fade(step);
    this.bank.setSampleRate(sampleRate);
    this.applyTimes();
    this.clear();
  }

  /** Einstellungen übernehmen; `active` false = alles gleitet auf neutral. */
  configure(active: boolean, raw: unknown): void {
    if (raw === this.lastRaw && active === this.lastActive) return;
    this.lastRaw = raw; this.lastActive = active;
    this.active = active;
    if (active) { this.settings = suiteSettings(raw); this.applyTimes(); }
    this.bank.configure(this.settings.filters, active && this.settings.eqOn);
  }

  private applyTimes(): void {
    const { mb, comp } = this.settings;
    for (let b = 0; b < BANDS; b++) this.bandReduction[b].setTimes(mb.bands[b].attack, mb.bands[b].release, this.rate);
    this.busReduction.setTimes(comp.attack, comp.release, this.rate);
  }

  private get satOn(): boolean { const s = this.settings.sat; return this.active && s.on && ((s.drive > 0 && s.mix > 0) || s.exciter > 0); }
  private get stereoOn(): boolean { const s = this.settings.stereo; return this.active && s.on && (s.width !== 1 || s.monoHz > STEREO_MONO_OFF_HZ || s.depth > 0); }

  /** Zusatzlatenz in Samples: nur das Oversampling der Sättigung. */
  get latencySamples(): number { return this.satOn ? this.satOs.latencySamples : 0; }

  /** Nichts zu tun und nichts klingt: der Aufrufer darf überspringen. */
  idle(): boolean {
    const s = this.settings;
    return this.bank.idle() && !this.satOn && this.satFade.value === 0
      && !(this.active && s.mb.on) && this.mbFade.value === 0
      && !(this.active && s.comp.on) && this.compFade.value === 0
      && !this.stereoOn && this.stereoFade.value === 0
      && !(this.active && s.limiter.on) && this.limFade.value === 0
      && !(this.active && s.limiter.gain > 0) && this.lift === 0;
  }

  clearReport(): void { const r = this.report; r.compDb = 0; r.bandDb[0] = r.bandDb[1] = r.bandDb[2] = 0; r.limiterDb = 0; }

  process(channels: readonly Block[], frames: number): void {
    if (this.idle()) return;
    const chans = Math.min(channels.length, this.maxChannels), s = this.settings;
    for (let ch = 0; ch < chans; ch++) {
      const buf = channels[ch];
      for (let i = 0; i < frames; i++) if (!Number.isFinite(buf[i])) buf[i] = 0;
    }
    this.bank.process(channels, frames);
    if (this.satOn || this.satFade.value > 0) this.saturate(channels, chans, frames);
    if ((this.active && s.mb.on) || this.mbFade.value > 0) this.multiband(channels, chans, frames);
    if ((this.active && s.comp.on) || this.compFade.value > 0) this.compress(channels, chans, frames);
    if (chans >= 2 && (this.stereoOn || this.stereoFade.value > 0)) this.stereo(channels[0], channels[1], frames);
    else if (chans < 2) this.stereoFade.value = 0;
    this.limit(channels, chans, frames);
  }

  private saturate(channels: readonly Block[], chans: number, frames: number): void {
    const s = this.settings.sat, on = this.satOn, fade = this.satFade;
    if (fade.value === 0) {
      this.satOs.reset(); this.excOs.reset(); this.dc.fill(0); this.excHp.fill(0);
      this.drive = s.drive; this.satMix = s.mix; this.exc = s.exciter;
      this.satShaper.set(this.drive, this.satMix, s.tube);
    }
    // Hochpass 2. Ordnung vor und hinter dem Exciter (nur Höhen hinein, nur neue Höhen heraus).
    const g = Math.tan((Math.PI * Math.min(s.exciterHz, this.rate * 0.45)) / this.rate), k = Math.SQRT2, a1 = 1 / (1 + g * (g + k));
    const dcCoef = smoothingCoefficient(0.05, this.rate), hp = this.excHp;
    for (let i = 0; i < frames; i++) {
      if (this.drive !== s.drive || this.satMix !== s.mix) {
        this.drive = near(this.drive + (s.drive - this.drive) * this.glide, s.drive);
        this.satMix = near(this.satMix + (s.mix - this.satMix) * this.glide, s.mix);
      }
      this.exc = near(this.exc + (s.exciter - this.exc) * this.glide, s.exciter);
      this.satShaper.set(this.drive, this.satMix, s.tube);
      const wet = fade.next(on);
      for (let ch = 0; ch < chans; ch++) {
        const x = channels[ch][i];
        let y = this.satOs.process(ch, x, this.satShaper);
        // Gleichanteil der unsymmetrischen Kennlinie entfernen (nur die Differenz, Bass bleibt).
        if (s.tube) { this.dc[ch] += dcCoef * (y - x - this.dc[ch]); y -= this.dc[ch]; }
        if (this.exc > 0) {
          const o = ch * 4;
          let v = (x - (g + k) * hp[o] - hp[o + 1]) * a1, v1 = g * v, bp = v1 + hp[o], v2 = g * bp;
          hp[o] = bp + v1; hp[o + 1] = v2 + v2 + hp[o + 1];
          const e = this.excOs.process(ch, v, this.excShaper);
          v = (e - (g + k) * hp[o + 2] - hp[o + 3]) * a1; v1 = g * v; bp = v1 + hp[o + 2]; v2 = g * bp;
          hp[o + 2] = bp + v1; hp[o + 3] = v2 + v2 + hp[o + 3];
          y += v * this.exc;
        }
        channels[ch][i] = x + (y - x) * wet;
      }
    }
  }

  /** Drei Bänder über Linkwitz-Riley 24 dB/Okt.; ohne Reduktion ist die Summe ein Allpass. */
  private multiband(channels: readonly Block[], chans: number, frames: number): void {
    const s = this.settings.mb, on = this.active && s.on, fade = this.mbFade, z = this.xover, rate = this.rate, k = Math.SQRT2;
    if (fade.value === 0) { z.fill(0); for (const r of this.bandReduction) r.reset(); for (let b = 0; b < BANDS; b++) this.bandGain[b] = s.bands[b].gain; }
    const g1 = Math.tan((Math.PI * s.low) / rate), a1 = 1 / (1 + g1 * (g1 + k));
    const g2 = Math.tan((Math.PI * Math.min(s.high, rate * 0.45)) / rate), a2 = 1 / (1 + g2 * (g2 + k));
    const split = this.bandScratch, gains = this.gainScratch;
    for (let i = 0; i < frames; i++) {
      const wet = fade.next(on);
      let p0 = 0, p1 = 0, p2 = 0;
      for (let ch = 0; ch < chans; ch++) {
        const o = ch * 10, x = channels[ch][i];
        // Weiche 1: Tiefpass 4. Ordnung, Rest = Allpass − Tiefpass (exakt der LR-Hochpass).
        let v = (x - (g1 + k) * z[o] - z[o + 1]) * a1, bp = g1 * v + z[o], lp = g1 * bp + z[o + 1];
        z[o] = bp + g1 * v; z[o + 1] = lp + g1 * bp;
        const ap1 = x - 2 * k * bp;
        v = (lp - (g1 + k) * z[o + 2] - z[o + 3]) * a1; bp = g1 * v + z[o + 2]; const low = g1 * bp + z[o + 3];
        z[o + 2] = bp + g1 * v; z[o + 3] = low + g1 * bp;
        const upper = ap1 - low;
        // Weiche 2 auf den Rest.
        v = (upper - (g2 + k) * z[o + 4] - z[o + 5]) * a2; bp = g2 * v + z[o + 4]; lp = g2 * bp + z[o + 5];
        z[o + 4] = bp + g2 * v; z[o + 5] = lp + g2 * bp;
        const ap2 = upper - 2 * k * bp;
        v = (lp - (g2 + k) * z[o + 6] - z[o + 7]) * a2; bp = g2 * v + z[o + 6]; const mid = g2 * bp + z[o + 7];
        z[o + 6] = bp + g2 * v; z[o + 7] = mid + g2 * bp;
        const high = ap2 - mid;
        // Tiefes Band durch denselben Allpass wie Weiche 2, damit die Summe eben bleibt.
        v = (low - (g2 + k) * z[o + 8] - z[o + 9]) * a2; bp = g2 * v + z[o + 8];
        z[o + 9] += 2 * g2 * bp; z[o + 8] = bp + g2 * v;
        const lowAligned = low - 2 * k * bp;
        split[ch * 3] = lowAligned; split[ch * 3 + 1] = mid; split[ch * 3 + 2] = high;
        p0 = Math.max(p0, Math.abs(lowAligned)); p1 = Math.max(p1, Math.abs(mid)); p2 = Math.max(p2, Math.abs(high));
      }
      for (let b = 0; b < BANDS; b++) {
        const band = s.bands[b], gr = this.bandReduction[b].next(b === 0 ? p0 : b === 1 ? p1 : p2, band.threshold, band.ratio, 6);
        this.bandGain[b] = near(this.bandGain[b] + (band.gain - this.bandGain[b]) * this.glide, band.gain);
        const db = this.bandGain[b] - gr;
        gains[b] = db === 0 ? 1 : Math.exp(db * DB_TO_LN);
        if (gr * wet > this.report.bandDb[b]) this.report.bandDb[b] = gr * wet;
      }
      for (let ch = 0; ch < chans; ch++) {
        const x = channels[ch][i], y = split[ch * 3] * gains[0] + split[ch * 3 + 1] * gains[1] + split[ch * 3 + 2] * gains[2];
        channels[ch][i] = x + (y - x) * wet;
      }
    }
    for (let i = 0; i < z.length; i++) if (!(Math.abs(z[i]) > 1e-20 && Math.abs(z[i]) < 1e6)) z[i] = 0;
  }
  private readonly bandScratch = new Float64Array(8 * BANDS);
  private readonly gainScratch = new Float64Array(BANDS);

  private compress(channels: readonly Block[], chans: number, frames: number): void {
    const s = this.settings.comp, on = this.active && s.on, fade = this.compFade;
    if (fade.value === 0) { this.busReduction.reset(); this.makeup = s.makeup; this.busMix = s.mix; }
    for (let i = 0; i < frames; i++) {
      const wet = fade.next(on), peak = peakOf(channels, chans, i);
      const gr = this.busReduction.next(peak, s.threshold, s.ratio, s.knee);
      this.makeup = near(this.makeup + (s.makeup - this.makeup) * this.glide, s.makeup);
      this.busMix = near(this.busMix + (s.mix - this.busMix) * this.glide, s.mix);
      if (gr * wet > this.report.compDb) this.report.compDb = gr * wet;
      const db = this.makeup - gr;
      if (db === 0) continue;
      const gain = 1 + (Math.exp(db * DB_TO_LN) - 1) * this.busMix * wet;
      for (let ch = 0; ch < chans; ch++) channels[ch][i] *= gain;
    }
  }

  private stereo(left: Block, right: Block, frames: number): void {
    const s = this.settings.stereo, on = this.stereoOn, fade = this.stereoFade, rate = this.rate, z = this.sideHp;
    const monoOn = s.monoHz > STEREO_MONO_OFF_HZ ? 1 : 0;
    if (fade.value === 0) { z.fill(0); this.delay.fill(0); this.depthLp = 0; this.width = s.width; this.mono = monoOn; this.depth = s.depth; }
    const g = Math.tan((Math.PI * s.monoHz) / rate), k = Math.SQRT2, a1 = 1 / (1 + g * (g + k));
    const cut = 1 - Math.exp((-2 * Math.PI * DEPTH_CUT_HZ) / rate), size = Math.round(rate * DEPTH_DELAY_SEC);
    for (let i = 0; i < frames; i++) {
      const wet = fade.next(on), l = left[i], r = right[i], mid = (l + r) * 0.5;
      let side = (l - r) * 0.5;
      this.width = near(this.width + (s.width - this.width) * this.glide, s.width);
      this.mono = near(this.mono + (monoOn - this.mono) * this.glide, monoOn);
      this.depth = near(this.depth + (s.depth - this.depth) * this.glide, s.depth);
      const v = (side - (g + k) * z[0] - z[1]) * a1, bp = g * v + z[0], lp = g * bp + z[1];
      z[0] = bp + g * v; z[1] = lp + g * bp;
      side = (side + (v - side) * this.mono) * this.width;
      const late = this.delay[this.delayPos];
      this.delay[this.delayPos] = mid;
      this.delayPos = this.delayPos + 1 >= size ? 0 : this.delayPos + 1;
      this.depthLp += cut * (late - this.depthLp);
      side += (late - this.depthLp) * this.depth * DEPTH_LEVEL;
      left[i] = l + (mid + side - l) * wet;
      right[i] = r + (mid - side - r) * wet;
    }
    if (!(Math.abs(z[0]) > 1e-20)) z[0] = 0;
    if (!(Math.abs(z[1]) > 1e-20)) z[1] = 0;
  }

  /** Anhebung und Limiter ohne Vorlauf (sofortiger Attack). Den Main schützt dahinter die True-Peak-Stufe. */
  private limit(channels: readonly Block[], chans: number, frames: number): void {
    const s = this.settings.limiter, on = this.active && s.on, fade = this.limFade, target = this.active ? s.gain : 0;
    if (!on && fade.value === 0 && target === 0 && this.lift === 0) return;
    const release = 1 - smoothingCoefficient(s.release / 1000, this.rate);
    if (fade.value === 0) this.limiterGr = 0;
    for (let i = 0; i < frames; i++) {
      const wet = fade.next(on);
      this.lift = near(this.lift + (target - this.lift) * this.glide, target);
      let db = this.lift;
      if (wet > 0) {
        const want = Math.max(0, toDb(peakOf(channels, chans, i)) + db - s.ceiling), relaxed = this.limiterGr * release;
        this.limiterGr = want > relaxed ? want : relaxed < FLOOR_DB ? 0 : relaxed;
        db -= this.limiterGr * wet;
        if (this.limiterGr * wet > this.report.limiterDb) this.report.limiterDb = this.limiterGr * wet;
      }
      if (db === 0) continue;
      const gain = Math.exp(db * DB_TO_LN);
      for (let ch = 0; ch < chans; ch++) channels[ch][i] *= gain;
    }
  }

  /** Klanginhalt leeren (Quelle widerrufen, Ratenwechsel); Regler bleiben stehen. */
  clear(): void {
    this.bank.clear(); this.satOs.reset(); this.excOs.reset();
    this.dc.fill(0); this.excHp.fill(0); this.xover.fill(0); this.sideHp.fill(0); this.delay.fill(0);
    this.depthLp = 0; this.limiterGr = 0;
    for (const r of this.bandReduction) r.reset();
    this.busReduction.reset();
  }

  reset(): void {
    this.clear(); this.bank.reset();
    this.satFade.value = this.mbFade.value = this.compFade.value = this.stereoFade.value = this.limFade.value = 0;
    this.lift = 0;
  }
}

function near(v: number, target: number): number { return Math.abs(target - v) < 1e-5 ? target : v; }
function peakOf(channels: readonly Block[], chans: number, i: number): number {
  let peak = 0;
  for (let ch = 0; ch < chans; ch++) { const a = Math.abs(channels[ch][i]); if (a > peak) peak = a; }
  return peak;
}
