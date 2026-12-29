/**
 * spatialMONK · Raumanteil im Kopfhörer-Monitor (TODO 5.2).
 *
 * Aus dem Raumplan entstehen je virtuellem Lautsprecher vier erste
 * Wandreflexionen (Spiegelquellen, mit Laufzeit, Pegel und Ohrunterschied) und
 * ein kurzer gemeinsamer Nachhall (vier Verzögerungen, dämpfend gekoppelt).
 * Der Direktschall kommt weiter aus der HRIR-Faltung. Nur im privaten
 * Kopfhörerweg, nie im Main.
 *
 * `configure` rechnet im Steuerpfad in einen Wartesatz; `addInto` blendet kurz
 * aus, tauscht und blendet wieder ein (klickfrei) und legt nichts an.
 */
import { SOUND_SPEED_MPS, type ClubPlan } from './clubPlanner';
import { speakerHeadDirection } from './binauralGeometry';

const WALL_REFLECTION = 0.6;
const HEAD_RADIUS_M = 0.0875;
/** Schallweg der längsten Reflexion: 2 × Raumdiagonale von 30 × 30 m passt hinein. */
const MAX_DELAY_S = 0.3;
const TAPS = 8; // 4 Wände × 2 Ohren
const LATE_LEVEL = 0.35;
const MAX_BLOCK = 128;

interface TapSet { delay: Int32Array; gain: Float32Array; lateDelay: Int32Array; lateFeedback: Float32Array }

/** Pegel des Direktschalls je Lautsprecher: näher lauter, im Mittel (Leistung) unverändert. */
export function distanceGains(plan: ClubPlan, amount: number): number[] {
  const distance = plan.satellites.map((s) => Math.max(0.5, speakerHeadDirection(s.positionM, plan.listenerM).distanceM));
  const raw = distance.map((d) => 1 / d);
  const rms = Math.sqrt(raw.reduce((a, g) => a + g * g, 0) / raw.length);
  const a = Math.max(0, Math.min(1, amount));
  return raw.map((g) => (g / rms) ** a);
}

export class MonitorRoomStage {
  private readonly line: Float32Array[];
  private readonly mask: number;
  private write = 0;
  /** Samples in Folge ohne Ton je Kanal: ab Pufferlänge ist die Leitung leer. */
  private readonly quiet: Int32Array;
  private readonly dry = new Float32Array(MAX_BLOCK);
  private readonly earlyL = new Float32Array(MAX_BLOCK);
  private readonly earlyR = new Float32Array(MAX_BLOCK);
  private readonly late: Float32Array[];
  private readonly lateMask: number;
  private readonly damp = new Float64Array(4);
  private active: TapSet | null = null;
  private pending: TapSet | null = null;
  private wet = 0;
  private target = 0;
  private readonly step: number;
  /** Puffer enthalten alten Klang (nach einer Pause). */
  private stale = false;

  constructor(readonly channels: number, private readonly sampleRate: number) {
    let size = 1; while (size < sampleRate * MAX_DELAY_S) size <<= 1;
    this.mask = size - 1;
    this.line = Array.from({ length: channels }, () => new Float32Array(size));
    this.quiet = new Int32Array(channels).fill(size);
    let lateSize = 1; while (lateSize < sampleRate * 0.12) lateSize <<= 1;
    this.lateMask = lateSize - 1;
    this.late = Array.from({ length: 4 }, () => new Float32Array(lateSize));
    this.step = 1 / (0.015 * sampleRate);
  }

  /** Steuerpfad: Reflexionen für Raumplan und Blickrichtung. */
  configure(plan: ClubPlan, yawDeg: number): void {
    const n = this.channels, sr = this.sampleRate;
    if (plan.satellites.length !== n) throw new RangeError('Plan channel mismatch');
    const { widthM: w, depthM: d } = plan.room;
    const set: TapSet = { delay: new Int32Array(n * TAPS), gain: new Float32Array(n * TAPS), lateDelay: new Int32Array(4), lateFeedback: new Float32Array(4) };
    plan.satellites.forEach((s, index) => {
      const ch = s.outputChannel ?? index;
      const p = s.positionM, direct = Math.max(0.5, speakerHeadDirection(p, plan.listenerM).distanceM);
      const images = [{ x: w - p.x, y: p.y }, { x: -w - p.x, y: p.y }, { x: p.x, y: d - p.y }, { x: p.x, y: -d - p.y }];
      images.forEach((image, k) => {
        const { azimuthDeg, distanceM } = speakerHeadDirection(image, plan.listenerM, yawDeg);
        const side = Math.sin(azimuthDeg * Math.PI / 180); // +1 = rechts
        const angle = Math.asin(side);
        const itd = HEAD_RADIUS_M / SOUND_SPEED_MPS * (Math.abs(angle) + Math.abs(side));
        const gain = WALL_REFLECTION * direct / Math.max(direct, distanceM) / Math.sqrt(n);
        const extra = Math.max(0, distanceM - direct) / SOUND_SPEED_MPS;
        for (let ear = 0; ear < 2; ear++) {
          const far = ear === 0 ? side > 0 : side < 0;
          const i = ch * TAPS + k * 2 + ear;
          set.delay[i] = Math.min(this.mask - 1, Math.max(1, Math.round((extra + (far ? itd : 0)) * sr)));
          set.gain[i] = gain * (far ? 1 - 0.6 * Math.abs(side) : 1);
        }
      });
    });
    // Nachhall: mittlere freie Weglänge des Raums, 0,25–0,6 s je nach Größe.
    const path = Math.PI * w * d / (2 * (w + d));
    const rt60 = Math.max(0.25, Math.min(0.6, 0.2 + Math.sqrt(w * d) * 0.03));
    [1, 1.27, 1.61, 1.93].forEach((ratio, i) => {
      set.lateDelay[i] = Math.min(this.lateMask - 1, Math.max(64, Math.round(path / SOUND_SPEED_MPS * ratio * sr) | 1));
      set.lateFeedback[i] = 10 ** (-3 * set.lateDelay[i] / sr / rt60);
    });
    this.pending = set;
  }

  setAmount(amount: number): void { this.target = Number.isFinite(amount) ? Math.max(0, Math.min(1, amount)) : 0; }

  private clear(): void {
    for (const l of this.line) l.fill(0);
    this.quiet.fill(this.mask + 1);
    for (const l of this.late) l.fill(0);
    this.damp.fill(0); this.stale = false;
  }

  reset(): void { this.clear(); this.wet = 0; }

  /** Raumanteil zu `l`/`r` addieren (höchstens 128 Frames). Ohne Anteil kostet der Aufruf nichts. */
  addInto(input: readonly Float32Array[], l: Float32Array, r: Float32Array, frames: number): void {
    if (this.pending && this.wet === 0) { this.active = this.pending; this.pending = null; }
    const set = this.active;
    if (!set || (this.target === 0 && this.wet === 0)) { this.stale = true; return; }
    if (this.stale) this.clear();
    const { delay, gain, lateDelay, lateFeedback } = set;
    const mask = this.mask, lateMask = this.lateMask, damp = this.damp, scale = LATE_LEVEL / Math.sqrt(this.channels);
    const [d0, d1, d2, d3] = this.late;
    const goal = this.pending ? 0 : this.target;
    let w = this.write, wet = this.wet;
    const dry = this.dry, earlyL = this.earlyL, earlyR = this.earlyR;
    dry.fill(0); earlyL.fill(0); earlyR.fill(0);
    for (let c = 0; c < this.channels; c++) {
      const line = this.line[c], x = input[c];
      let silent = true;
      for (let n = 0; n < frames; n++) if (x[n] !== 0) { silent = false; break; }
      if (silent && this.quiet[c] > mask) continue;
      this.quiet[c] = silent ? this.quiet[c] + frames : 0;
      for (let n = 0; n < frames; n++) {
        const s = x[n], v = s === s && s < 1e6 && s > -1e6 ? s : 0;
        line[(w + n) & mask] = v; dry[n] += v;
      }
      for (let t = c * TAPS; t < (c + 1) * TAPS; t++) {
        const g = gain[t], from = (w - delay[t]) & mask, out = (t & 1) === 0 ? earlyL : earlyR;
        if (from + frames <= line.length) for (let n = 0; n < frames; n++) out[n] += line[from + n] * g;
        else for (let n = 0; n < frames; n++) out[n] += line[(from + n) & mask] * g;
      }
    }
    for (let n = 0; n < frames; n++, w++) {
      // Vier Verzögerungen über eine Hadamard-Matrix gekoppelt, Höhen klingen schneller ab.
      const a = damp[0] += 0.6 * (d0[(w - lateDelay[0]) & lateMask] * lateFeedback[0] - damp[0]);
      const b = damp[1] += 0.6 * (d1[(w - lateDelay[1]) & lateMask] * lateFeedback[1] - damp[1]);
      const c = damp[2] += 0.6 * (d2[(w - lateDelay[2]) & lateMask] * lateFeedback[2] - damp[2]);
      const d = damp[3] += 0.6 * (d3[(w - lateDelay[3]) & lateMask] * lateFeedback[3] - damp[3]);
      // 1e-20: hält den ausklingenden Hall aus dem langsamen Zahlenbereich heraus.
      const feed = dry[n] * scale + 1e-20, q = w & lateMask;
      d0[q] = (a + b + c + d) * 0.5 + feed; d1[q] = (a - b + c - d) * 0.5 + feed;
      d2[q] = (a + b - c - d) * 0.5 - feed; d3[q] = (a - b - c + d) * 0.5 + feed;
      if (wet < goal) wet = Math.min(goal, wet + this.step);
      else if (wet > goal) wet = Math.max(goal, wet - this.step);
      l[n] += (earlyL[n] + a - c) * wet; r[n] += (earlyR[n] + b - d) * wet;
    }
    this.write = w & 0x3fffffff; this.wet = wet;
  }
}
