/**
 * audioMONASTRY · instrumentMONK – MIDI-Ausdruck (Pitchbend, CC1/7/11/64)
 * =====================================================================
 * Reine Zustandslogik zwischen Controller-Eingang und Instrument. Keine
 * Audio-, Netz- oder Speicherzugriffe – die Umsetzung im Klang liegt bei den
 * Instrument-Pfaden (itSynth-Worklet, additiver Synth, SFZ-Bank).
 *
 *   * Pitchbend 14 Bit (8192 = Mitte) → Halbtöne, Standardbereich ±2; der
 *     Controller stellt ihn per RPN 0 (CC101/100 = 0, CC6 Halbtöne, CC38 Cent)
 *   * CC1 Modwheel → 0..1
 *   * CC7 Volume / CC11 Expression → linearer Faktor (v/127)² je Regler,
 *     multipliziert (MMA-Empfehlung: 40·log10(v/127) dB)
 *   * CC64 Sustain: Note-Off bei gedrücktem Pedal wird zurückgehalten und
 *     beim Loslassen (Wert < 64) nachgeholt
 */

const PITCH_BEND_CENTER = 8192;
const DEFAULT_PITCH_BEND_RANGE = 2;
/** Größter Bereich, den die Klangpfade umsetzen (Halbtöne). */
const MAX_PITCH_BEND_RANGE = 48;

const CC_MOD_WHEEL = 1;
const CC_VOLUME = 7;
const CC_EXPRESSION = 11;
export const CC_SUSTAIN = 64;
const CC_DATA_MSB = 6;
const CC_DATA_LSB = 38;
const CC_NRPN_LSB = 98;
const CC_NRPN_MSB = 99;
const CC_RPN_LSB = 100;
const CC_RPN_MSB = 101;
const RPN_NONE = 127;

/** 14-Bit-Pitchbend → Halbtöne. Mitte 8192 = 0, 0 = −range, 16383 = +range. */
export function pitchBendToSemitones(value14: number, range = DEFAULT_PITCH_BEND_RANGE): number {
  if (!Number.isFinite(value14) || !Number.isFinite(range)) return 0;
  const v = Math.max(0, Math.min(16383, Math.round(value14))) - PITCH_BEND_CENTER;
  const r = Math.max(0, Math.min(MAX_PITCH_BEND_RANGE, range));
  return v >= 0 ? (v / 8191) * r : (v / 8192) * r;
}

/** 7-Bit-Reglerwert → Lautstärkefaktor (v/127)². */
export function ccToGain(value7: number): number {
  if (!Number.isFinite(value7)) return 1;
  const v = Math.max(0, Math.min(127, Math.round(value7))) / 127;
  return v * v;
}

/** Gemeinsamer Ausdruckszustand, wie ihn die Instrumente umsetzen. */
export interface InstrumentExpression {
  /** Tonhöhenversatz in Halbtönen (Pitchbend). */
  pitchBendSemis: number;
  /** Modwheel 0..1. */
  modWheel: number;
  /** Lautstärkefaktor aus CC7 × CC11 (0..1). */
  gain: number;
}

/**
 * Zustand eines Kanals: Regler + Sustain-Pedal. Notenidentität ist die
 * Note (MIDI-Nummer oder Name), so wie sie an `noteOn`/`noteOff` übergeben wird.
 */
export type ExpressionNote = number | string;

export class MidiExpressionState {
  pitchBendRange = DEFAULT_PITCH_BEND_RANGE;
  private bend14 = PITCH_BEND_CENTER;
  private mod7 = 0;
  private volume7 = 100;
  private expression7 = 127;
  private sustainDown = false;
  /** Gewählter RPN (127/127 = keiner); Datenwerte wirken nur auf RPN 0. */
  private rpnMsb = RPN_NONE;
  private rpnLsb = RPN_NONE;
  /** Gedrückte Tasten. */
  private readonly held = new Set<ExpressionNote>();
  /** Losgelassene, aber vom Pedal gehaltene Noten. */
  private readonly sustained = new Set<ExpressionNote>();

  get sustain(): boolean {
    return this.sustainDown;
  }

  expression(): InstrumentExpression {
    return {
      pitchBendSemis: pitchBendToSemitones(this.bend14, this.pitchBendRange),
      modWheel: this.mod7 / 127,
      gain: ccToGain(this.volume7) * ccToGain(this.expression7),
    };
  }

  setPitchBend(value14: number): void {
    if (!Number.isFinite(value14)) return;
    this.bend14 = Math.max(0, Math.min(16383, Math.round(value14)));
  }

  /**
   * Control Change. Liefert bei CC64 hoch die jetzt freizugebenden Noten,
   * sonst eine leere Liste. `true` im Feld `expressionChanged`, wenn sich
   * der Klangausdruck (Bend/Mod/Lautstärke) geändert hat.
   */
  controlChange(controller: number, value7: number): { release: ExpressionNote[]; expressionChanged: boolean } {
    const v = Number.isFinite(value7) ? Math.max(0, Math.min(127, Math.round(value7))) : 0;
    switch (controller) {
      case CC_MOD_WHEEL: this.mod7 = v; return { release: [], expressionChanged: true };
      case CC_VOLUME: this.volume7 = v; return { release: [], expressionChanged: true };
      case CC_EXPRESSION: this.expression7 = v; return { release: [], expressionChanged: true };
      case CC_SUSTAIN: return { release: this.setSustain(v >= 64), expressionChanged: false };
      case CC_RPN_MSB: this.rpnMsb = v; break;
      case CC_RPN_LSB: this.rpnLsb = v; break;
      // NRPN gewählt: folgende Datenwerte gehören nicht zum Pitchbend-Bereich.
      case CC_NRPN_MSB:
      case CC_NRPN_LSB: this.rpnMsb = this.rpnLsb = RPN_NONE; break;
      // Viele Controller senden nur CC6 – der Bereich gilt sofort, CC38 ergänzt Cent.
      case CC_DATA_MSB: return { release: [], expressionChanged: this.setBendRange(v) };
      case CC_DATA_LSB: return { release: [], expressionChanged: this.setBendRange(Math.floor(this.pitchBendRange) + Math.min(99, v) / 100) };
    }
    return { release: [], expressionChanged: false };
  }

  private setBendRange(semis: number): boolean {
    if (this.rpnMsb !== 0 || this.rpnLsb !== 0) return false;
    this.pitchBendRange = Math.min(MAX_PITCH_BEND_RANGE, semis);
    return true;
  }

  /** Pedal setzen; beim Loslassen die gehaltenen (nicht mehr gedrückten) Noten. */
  setSustain(down: boolean): ExpressionNote[] {
    this.sustainDown = down;
    if (down) return [];
    const out = [...this.sustained];
    this.sustained.clear();
    return out;
  }

  noteOn(note: ExpressionNote): void {
    this.held.add(note);
    // Erneuter Anschlag einer gehaltenen Note: sie gehört wieder der Taste.
    this.sustained.delete(note);
  }

  /** `true`: Note jetzt freigeben. `false`: Pedal hält sie. */
  noteOff(note: ExpressionNote): boolean {
    this.held.delete(note);
    if (this.sustainDown) {
      this.sustained.add(note);
      return false;
    }
    return true;
  }
}
