/**
 * audioMONASTRY · VisualMONK – V8.1 Parameter-Modulation je Effekt
 * ================================================================
 * Jeder Effekt bekommt vom automatischen Regisseur eine Modulation seiner Stärke:
 *  - Audio-Hüllkurve (Quelle Bass/Mitten/Höhen/Melodie/Onset, Attack/Release, Bereich) und/oder
 *  - BPM-synchroner LFO (¼ … 4 Takte, Sinus/Dreieck/weicher Zufall).
 * Die Wahl je Effekt und Phase ist geseedet (`planModulation`), also pro Track verschieden und reproduzierbar.
 * Der Laufzeitzustand (`ModulatorBank`) wird in-place fortgeschrieben: keine Allokation pro Frame nach dem Anlegen.
 */
import type { AudioFeatures } from './types';
import { clamp01, hash01, hashU32, mulberry32 } from './visRng';

export type ModSource = 'bass' | 'mid' | 'treble' | 'melody' | 'onset';
export const MOD_SOURCES: readonly ModSource[] = ['bass', 'mid', 'treble', 'melody', 'onset'];
/** LFO-Längen in Takten (¼ … 4). */
export const LFO_BARS: readonly number[] = [0.25, 0.5, 1, 2, 4];
export type LfoShape = 'sine' | 'tri' | 'smooth';
const LFO_SHAPES: readonly LfoShape[] = ['sine', 'tri', 'smooth'];

export interface ModPlan {
  source: ModSource;
  /** Hüllkurve in Sekunden. */
  attackS: number;
  releaseS: number;
  /** Bereich der resultierenden Effektstärke. */
  lo: number;
  hi: number;
  lfoBars: number;
  lfoShape: LfoShape;
  lfoPhase: number;
  /** Gewichte (Summe ≤ 1); der Rest ist ein ruhiger Mittelwert. */
  envWeight: number;
  lfoWeight: number;
}

/** Wie lebhaft eine Phase moduliert: Höhepunkt schnell/weit, Auflösung langsam/eng. */
const PHASE_FEEL: Record<string, { attack: [number, number]; release: [number, number]; span: [number, number]; bars: readonly number[] }> = {
  build: { attack: [0.04, 0.12], release: [0.4, 1.2], span: [0.35, 0.7], bars: [1, 2, 4] },
  trance: { attack: [0.03, 0.1], release: [0.3, 0.9], span: [0.4, 0.8], bars: [0.5, 1, 2] },
  peak: { attack: [0.01, 0.05], release: [0.12, 0.5], span: [0.55, 1], bars: [0.25, 0.5, 1] },
  release: { attack: [0.08, 0.2], release: [0.8, 1.6], span: [0.25, 0.55], bars: [2, 4] },
};

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Geseedete Modulation für Effekt + Phase. Rein: gleicher Seed/Effekt/Phase/Szene → gleicher Plan. */
export function planModulation(seed: number, effectId: string, phaseId: string, sceneKey = ''): ModPlan {
  const feel = PHASE_FEEL[phaseId] ?? PHASE_FEEL.trance;
  const rng = mulberry32(hashU32(seed, `mod|${effectId}|${phaseId}|${sceneKey}`));
  const source = MOD_SOURCES[Math.floor(rng() * MOD_SOURCES.length)];
  const span = lerp(feel.span[0], feel.span[1], rng());
  const lo = lerp(0.1, 0.45, rng()) * (1 - span * 0.5);
  const hi = Math.min(1, lo + span);
  const kind = rng();
  const envWeight = kind < 0.35 ? 0.9 : kind < 0.65 ? 0.1 : 0.55; // nur Hüllkurve / nur LFO / beides
  const lfoWeight = kind < 0.35 ? 0.1 : kind < 0.65 ? 0.9 : 0.4;
  return {
    source,
    attackS: lerp(feel.attack[0], feel.attack[1], rng()),
    releaseS: lerp(feel.release[0], feel.release[1], rng()),
    lo,
    hi,
    lfoBars: feel.bars[Math.floor(rng() * feel.bars.length)],
    lfoShape: LFO_SHAPES[Math.floor(rng() * LFO_SHAPES.length)],
    lfoPhase: rng(),
    envWeight,
    lfoWeight,
  };
}

/** Wert der Quelle aus den Features (0..1). Ohne Melodie-Signal fällt „melody" auf die Mitten zurück. */
export function modSourceValue(source: ModSource, f: AudioFeatures): number {
  switch (source) {
    case 'bass': return f.bass;
    case 'mid': return f.mid;
    case 'treble': return f.treble;
    case 'onset': return f.onset;
    case 'melody':
      return f.melodyStrength === undefined ? f.mid : Math.max(f.melodyOnset ?? 0, f.melodyStrength * 0.6);
  }
}

/** LFO 0..1 bei Taktposition `barPos` (Takte seit Beginn; Bruchteil = Position im Takt). */
export function lfoValue(shape: LfoShape, bars: number, phase: number, barPos: number, seed: number, salt: string): number {
  const x = barPos / Math.max(0.01, bars) + phase;
  const frac = x - Math.floor(x);
  switch (shape) {
    case 'sine': return 0.5 + 0.5 * Math.sin(2 * Math.PI * frac);
    case 'tri': return frac < 0.5 ? frac * 2 : 2 - frac * 2;
    case 'smooth': {
      const cycle = Math.floor(x);
      const a = hash01(seed, `${salt}|${cycle}`);
      const b = hash01(seed, `${salt}|${cycle + 1}`);
      const s = frac * frac * (3 - 2 * frac);
      return a + (b - a) * s;
    }
  }
}

/** Taktuhr: macht aus `barPhase` (springt zurück auf 0) eine fortlaufende Taktposition. In-place, ohne Allokation. */
export interface BarClock {
  count: number;
  lastPhase: number;
  hasPhase: boolean;
}
export const createBarClock = (): BarClock => ({ count: 0, lastPhase: 0, hasPhase: false });

export function barPosition(clock: BarClock, f: AudioFeatures, timeS: number): number {
  if (typeof f.barPhase === 'number' && Number.isFinite(f.barPhase)) {
    if (clock.hasPhase && f.barPhase < clock.lastPhase - 0.5) clock.count += 1;
    clock.lastPhase = f.barPhase;
    clock.hasPhase = true;
    return clock.count + f.barPhase;
  }
  clock.hasPhase = false;
  const bpm = f.bpm > 0 ? f.bpm : 120;
  return (timeS * bpm) / 240;
}

interface Slot {
  plan: ModPlan;
  env: number;
  key: string;
}

/** Laufzeit-Modulatoren je Effekt. */
export class ModulatorBank {
  private readonly slots = new Map<string, Slot>();
  private lastTimeS = 0;
  readonly clock = createBarClock();
  /** Letzter Takt-Wert (für Phasenwechsel-Tests). */
  barPos = 0;

  constructor(private readonly seed: number) {}

  /** Beginn eines Frames: Zeit/Takt fortschreiben. Gibt dt zurück. */
  begin(f: AudioFeatures, timeS: number): number {
    const dt = Math.min(0.25, Math.max(0, timeS - this.lastTimeS));
    this.lastTimeS = timeS;
    this.barPos = barPosition(this.clock, f, timeS);
    return dt;
  }

  /** Neu planen, wenn Phase/Szene wechselt; die Hüllkurve läuft weiter (kein Sprung). */
  plan(effectId: string, phaseId: string, sceneKey: string): ModPlan {
    const key = `${phaseId}|${sceneKey}`;
    let slot = this.slots.get(effectId);
    if (!slot) {
      slot = { plan: planModulation(this.seed, effectId, phaseId, sceneKey), env: 0, key };
      this.slots.set(effectId, slot);
    } else if (slot.key !== key) {
      slot.plan = planModulation(this.seed, effectId, phaseId, sceneKey);
      slot.key = key;
    }
    return slot.plan;
  }

  /** Moduliert die Stärke eines Effekts (0..1) für diesen Frame. */
  amount(effectId: string, f: AudioFeatures, dt: number): number {
    const slot = this.slots.get(effectId);
    if (!slot) return 0.5;
    const p = slot.plan;
    const x = clamp01(modSourceValue(p.source, f));
    const tau = x > slot.env ? p.attackS : p.releaseS;
    slot.env += (x - slot.env) * (1 - Math.exp(-dt / Math.max(1e-3, tau)));
    const lfo = lfoValue(p.lfoShape, p.lfoBars, p.lfoPhase, this.barPos, this.seed, effectId);
    const m = clamp01(p.envWeight * slot.env + p.lfoWeight * lfo + (1 - p.envWeight - p.lfoWeight) * 0.5);
    return p.lo + (p.hi - p.lo) * m;
  }
}
