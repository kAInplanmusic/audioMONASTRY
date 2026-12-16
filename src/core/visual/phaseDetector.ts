/**
 * audioMONASTRY · VisualMONK – V8.3 automatische Phasenerkennung aus der Musik
 * ============================================================================
 * Erkennt Aufbau, Drop, Breakdown und Auflösung aus Bass-/Energieverlauf und schaltet die vorhandenen Phasen-Makros
 * (`visPhases.ts`, `phases.json`) um. Der Drop wird zum Höhepunkt (`peak`).
 *
 * Gegen Flackern:
 *  - Kennzahlen laufen über Glättungen verschiedener Zeitkonstanten (schnell/mittel/langsam),
 *  - getrennte Ein-/Austrittsschwellen (Hysterese), Bedingungen müssen eine Mindestzeit halten,
 *  - je Zustand eine Mindest-Haltezeit, und der Wechsel wird auf die nächste Taktgrenze gelegt
 *    (ohne Taktphase: Taktuhr aus BPM; spätestens nach `MAX_WAIT_S` sofort).
 * Zustand wird in-place fortgeschrieben, das Ergebnisobjekt wird wiederverwendet (keine Allokation pro Frame).
 */
import { deriveEnergy } from './audioReactive';
import type { AudioFeatures } from './types';
import { barPosition, createBarClock, type BarClock } from './visModulation';

export type MusicState = 'build' | 'drop' | 'breakdown' | 'release';

/** Zuordnung auf die Phasen-Makros: Drop ⇒ Höhepunkt, Breakdown ⇒ Auflösung (ruhig), Auflösung ⇒ Trance (Groove). */
export const STATE_TO_PHASE: Record<MusicState, string> = {
  build: 'build',
  drop: 'peak',
  breakdown: 'release',
  release: 'trance',
};

/** Mindest-Haltezeit je Zustand (Sekunden), bevor ein neuer Wechsel zulässig ist. */
export const MIN_HOLD_S: Record<MusicState, number> = { build: 6, drop: 8, breakdown: 6, release: 8 };
/** Wie lange ein Wechselgrund bestehen muss, bevor er gilt. */
const CONFIRM_S: Record<MusicState, number> = { build: 1.5, drop: 0.5, breakdown: 1.5, release: 1.5 };
/** Wartezeit auf die Taktgrenze. */
export const MAX_WAIT_S = 4;
const MAX_DROP_S = 90;
const SILENCE_ENERGY = 0.03;

export interface PhaseResult {
  state: MusicState;
  phaseId: string;
  /** Genau im Frame des Wechsels wahr. */
  changed: boolean;
  /** Sekunden seit dem letzten Wechsel. */
  heldS: number;
}

export class PhaseDetector {
  private state: MusicState = 'build';
  private sinceS = 0;
  private lastS = -1;
  private init = false;
  private fastE = 0;
  private midE = 0;
  private slowE = 0;
  private bassF = 0;
  private bassS = 0;
  private lowT = 0;
  private riseT = 0;
  private fallT = 0;
  private cand: MusicState | null = null;
  private candSinceS = 0;
  private lastBar = -1;
  private readonly clock: BarClock = createBarClock();
  readonly result: PhaseResult = { state: 'build', phaseId: STATE_TO_PHASE.build, changed: false, heldS: 0 };

  /** Ein Schritt pro Frame. Gibt das wiederverwendete Ergebnisobjekt zurück. */
  step(f: AudioFeatures, timeS: number): PhaseResult {
    const r = this.result;
    r.changed = false;
    if (!Number.isFinite(timeS)) return r;
    if (!this.init) {
      this.init = true;
      this.lastS = timeS;
      this.sinceS = timeS;
      this.lastBar = Math.floor(barPosition(this.clock, f, timeS));
      const e0 = deriveEnergy(f);
      this.fastE = this.midE = this.slowE = e0;
      this.bassF = this.bassS = f.bass;
      return r;
    }
    const dt = timeS - this.lastS;
    if (!(dt > 0)) return r;
    const dtc = Math.min(dt, 0.5); // große Lücken (Pause) nicht als Dauer zählen

    const e = deriveEnergy(f);
    const a = (tau: number) => 1 - Math.exp(-dtc / tau);
    this.fastE += (e - this.fastE) * a(0.5);
    this.midE += (e - this.midE) * a(3);
    this.slowE += (e - this.slowE) * a(14);
    this.bassF += (f.bass - this.bassF) * a(0.4);
    this.bassS += (f.bass - this.bassS) * a(10);
    this.lastS = timeS;

    // Zeitzähler mit Hysterese: Eintritt < 0.2, Austritt > 0.35 (dazwischen bleibt der Zähler stehen).
    if (this.bassF < 0.2) this.lowT += dtc; else if (this.bassF > 0.35) this.lowT = 0;
    if (this.fastE > this.midE + 0.02 && this.fastE > 0.1) this.riseT += dtc; else if (this.fastE < this.midE - 0.02) this.riseT = 0;
    if (this.fastE < this.slowE * 0.7) this.fallT += dtc; else if (this.fastE > this.slowE * 0.85) this.fallT = 0;

    const silent = this.fastE < SILENCE_ENERGY && this.midE < SILENCE_ENERGY;
    const dropCond = !silent && ((this.bassF > 0.5 && this.fastE - this.slowE > 0.12) || (this.bassF > 0.6 && this.bassF - this.bassS > 0.25));
    const breakdownCond = !silent && this.lowT >= 2.5;
    const riseCond = this.riseT >= 3 && this.bassF < 0.45;
    const held = timeS - this.sinceS;

    let next: MusicState | null = null;
    switch (this.state) {
      case 'build':
        next = dropCond ? 'drop' : breakdownCond ? 'breakdown' : null;
        break;
      case 'drop':
        next = breakdownCond ? 'breakdown' : this.fallT >= 3 || held >= MAX_DROP_S ? 'release' : null;
        break;
      case 'breakdown':
        next = dropCond ? 'drop' : riseCond ? 'build' : null;
        break;
      case 'release':
        next = dropCond ? 'drop' : breakdownCond ? 'breakdown' : riseCond ? 'build' : null;
        break;
    }

    if (next !== this.cand) {
      this.cand = next;
      this.candSinceS = timeS;
    }
    const bar = Math.floor(barPosition(this.clock, f, timeS));
    const boundary = bar !== this.lastBar;
    this.lastBar = bar;

    if (next && held >= MIN_HOLD_S[this.state] && timeS - this.candSinceS >= CONFIRM_S[next]) {
      const waited = timeS - this.candSinceS - CONFIRM_S[next];
      if (boundary || waited >= MAX_WAIT_S) {
        this.state = next;
        this.sinceS = timeS;
        this.cand = null;
        this.lowT = 0;
        this.riseT = 0;
        this.fallT = 0;
        r.changed = true;
      }
    }
    r.state = this.state;
    r.phaseId = STATE_TO_PHASE[this.state];
    r.heldS = timeS - this.sinceS;
    return r;
  }
}
