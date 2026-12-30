/**
 * DeckPlayer – eigenständiger Abspielkopf pro DJ-Deck.
 *
 * Hörbar wird ein Deck ausschließlich über die Sample-Stimme seines Kanals im
 * V2-Sink (`DeckVoice`, von der AudioEngine gebunden). Der V2-Sink speist den
 * lokalen Monitor und den Backend-Main; eine eigene WebAudio-Quelle wäre ein
 * zweiter, unzulässiger Ausgangspfad (vorher hing hier eine
 * AudioBufferSourceNode ohne Kontext und Ziel – das Deck war stumm).
 *
 * Der DeckPlayer hält Transport, Position, Rate, CUE/Hot Cues und Loops;
 * die Position wird aus der Audio-Uhr der Stimme angekert, nicht gezählt.
 */
import type { TrackType } from '../../types';
import { pitchShiftCents, pitchShiftSemitones } from '../../core/audio/worklets/timeStretchWorklet';

interface DeckHotCue {
  position: number; // Sekunden im Sample
  label: string; // A–H
}

interface DeckLoop {
  start: number; // Sekunden
  end: number;   // Sekunden
  enabled: boolean;
}

/** Loop-Bereich in Sekunden, wie er an die Stimme geht. */
export interface DeckVoiceLoop {
  start: number;
  end: number;
}

/** Start erst, wenn ein anderer Titel `position` (s) erreicht; `wait`: voraussichtliche Wartezeit (s). */
export interface DeckStartAlign { channel: TrackType; deck?: 0 | 1; position: number; wait: number }

/**
 * Hörbare Stimme eines Decks (Sample-Stimme des gebundenen V2-Kanals).
 * Befehle müssen in Aufrufreihenfolge wirken (Start → Rate → Loop).
 */
export interface DeckVoice {
  /** Audio-Uhr in Sekunden (gleiche Uhr, mit der die Stimme rendert). */
  now(): number;
  /** Startet ab `offset` (s); `false`, wenn das Deck nicht abspielen darf. */
  start(offset: number, rate: number, loop: DeckVoiceLoop | null, align?: DeckStartAlign): boolean;
  stop(): void;
  setRate(rate: number): void;
  setLoop(loop: DeckVoiceLoop | null): void;
  /** F2: Key Lock der Stimme (Tempo ändert die Tonhöhe nicht). */
  setKeyLock(enabled: boolean): void;
}

/** Slip-Aktionen (Bitmaske). */
const SLIP_HOTCUE = 1;
const SLIP_LOOP = 2;
const SLIP_SCRATCH = 4;

/** Ratenbereich der V2-Sample-Stimme (`V2SinkEngine`). */
const DECK_RATE_MIN = 0.25;
const DECK_RATE_MAX = 4;
const clampRate = (rate: number): number =>
  Math.max(DECK_RATE_MIN, Math.min(DECK_RATE_MAX, Number.isFinite(rate) ? rate : 1));

export interface DeckState {
  buffer: AudioBuffer | null;
  trackType: TrackType | null;
  position: number;       // aktuelle Position in Sekunden
  duration: number;       // Sample-Dauer in Sekunden
  rate: number;           // 1.0 = normal, 0.5 = halb, 2.0 = doppelt
  playing: boolean;
  cuePoint: number;       // CUE-Punkt in Sekunden (CDJ-Style)
  hotCues: DeckHotCue[];  // A–H (max 8)
  loops: DeckLoop[];      // gespeicherte Loops
  currentLoop: DeckLoop | null; // aktuell aktive Loop
  slipMode: boolean;      // Slip-Mode aktiv
  /**
   * Key Lock (Master Tempo): mit Key Lock dehnt die V2-Sample-Stimme per
   * WSOLA, die Rate ändert dann nur das Tempo (F2, `keyLockStretcher.ts`).
   */
  keyLock: boolean;
  /** Camelot Key des Tracks (z.B. "8A", "12B") */
  trackKey?: string;
  /** Grundton (z.B. "Am", "F#m") */
  trackNote?: string;
  /** BPM des Tracks */
  trackBpm?: number;
}

export class DeckPlayer {
  private voice: DeckVoice | null = null;
  private state: DeckState = this.getInitialState();
  private onPositionChangeCb: ((pos: number) => void) | null = null;
  private onEndedCb: (() => void) | null = null;
  private positionInterval: ReturnType<typeof setInterval> | null = null;
  private readonly deckId: 'L' | 'R';
  private anchorTime = 0;
  private anchorPosition = 0;
  /**
   * G3 Slip: Schattenkopf, der während Hot-Cue-Halten, Loop und Scratch mit
   * der Deck-Rate weiterläuft (Kontrollseite, aus derselben Audio-Uhr).
   * Bitmaske der laufenden Slip-Aktionen; 0 = kein Schatten.
   */
  private slipHolds = 0;
  private slipAnchorPos = 0;
  private slipAnchorTime = 0;

  constructor(deckId: 'L' | 'R') {
    this.deckId = deckId;
  }

  get side(): 'L' | 'R' {
    return this.deckId;
  }

  private getInitialState(): DeckState {
    return {
      buffer: null,
      trackType: null,
      position: 0,
      duration: 0,
      rate: 1,
      playing: false,
      cuePoint: 0,
      hotCues: [],
      loops: [],
      currentLoop: null,
      slipMode: false,
      keyLock: false,
    };
  }

  /**
   * Bindet die hörbare Stimme (Sample-Stimme des Deck-Kanals). Ein Wechsel
   * stoppt die alte Stimme; `null` trennt das Deck.
   */
  setVoice(voice: DeckVoice | null): void {
    if (this.voice === voice) return;
    if (this.state.playing) this.pause();
    this.voice = voice;
    voice?.setKeyLock(this.state.keyLock);
    this.notifyPositionChange();
  }

  hasVoice(): boolean {
    return this.voice !== null;
  }

  /**
   * Lädt ein Sample. Die Rate bleibt erhalten (Tempo-Fader steht weiter);
   * CUE, Hot Cues und Loops gehören zum alten Titel und werden geleert.
   */
  async loadSample(buffer: AudioBuffer, trackType: TrackType): Promise<void> {
    this.halt();
    this.state.buffer = buffer;
    this.state.trackType = trackType;
    this.state.duration = buffer.duration;
    this.state.position = 0;
    this.anchorPosition = 0;
    this.state.cuePoint = 0;
    this.state.hotCues = [];
    this.state.loops = [];
    this.state.currentLoop = null;
    this.slipHolds = 0;
    this.notifyPositionChange();
  }

  /** Eingeschaltete Loop oder `null`. */
  private enabledLoop(): DeckVoiceLoop | null {
    const loop = this.state.currentLoop;
    return loop?.enabled && loop.end > loop.start ? { start: loop.start, end: loop.end } : null;
  }

  /**
   * Loop, in dem die Stimme gerade läuft, oder `null`. Ein mit Slip gehaltener
   * Hot Cue setzt die Loop aus, sonst klänge statt des Cues eine Stelle im Loop.
   */
  private activeLoop(): DeckVoiceLoop | null {
    return this.slipHolds & SLIP_HOTCUE ? null : this.enabledLoop();
  }

  /** Stelle ab dem Loop-Ende in den Loop zurückgewickelt (wie die Stimme); davor unverändert. */
  private static wrapInLoop(position: number, loop: DeckVoiceLoop | null): number {
    if (!loop || position < loop.end) return position;
    return loop.start + ((position - loop.start) % (loop.end - loop.start));
  }

  /** Startet die Stimme ab `offset`; bei Ablehnung bleibt das Deck gestoppt. */
  private startVoice(offset: number, align?: DeckStartAlign): boolean {
    if (!this.voice || !this.state.buffer) return false;
    const ok = this.voice.start(offset, this.state.rate, this.activeLoop(), ...(align ? [align] : []));
    this.anchor(offset);
    if (align) this.anchorTime += align.wait;
    return ok;
  }

  /** Setzt den Zeitanker: Position = anchorPosition + (now - anchorTime) × rate. */
  private anchor(position: number): void {
    this.anchorPosition = position;
    this.anchorTime = this.voice ? this.voice.now() : 0;
    this.state.position = position;
  }

  /** Aktuelle Position aus dem Anker (inklusive Loop-Umlauf). */
  private computePosition(): number {
    if (!this.voice || !this.state.playing) return this.state.position;
    const pos = this.anchorPosition + Math.max(0, this.voice.now() - this.anchorTime) * this.state.rate;
    return Math.min(this.state.duration, DeckPlayer.wrapInLoop(pos, this.activeLoop()));
  }

  /**
   * Vor jeder Loop-Änderung: Position noch mit dem bisherigen Loop festhalten. Sonst zählt
   * die Anzeige alle Umläufe als gerade Strecke weiter, und Beat Jump, Hot Cue setzen und
   * SYNC rechnen mit einer Stelle, die gar nicht zu hören ist.
   */
  private holdPosition(): void {
    if (this.state.playing) this.anchor(this.computePosition());
  }

  /** Überträgt die aktive Loop auf die laufende Stimme (sample-genau im Worklet). */
  private applyLoop(): void {
    // G3: Loop an → Schatten starten; Loop aus → am Schatten weiterspielen.
    if (this.enabledLoop()) this.beginSlip(SLIP_LOOP);
    else if (this.slipHolds & SLIP_LOOP) {
      this.endSlip(SLIP_LOOP);
      if (this.slipHolds === 0) return; // endSlip hat die Stimme schon ohne Loop neu gestartet
    }
    if (!this.state.playing || !this.voice) return;
    // Neu ankern, damit die Anzeige den bisherigen Umlauf nicht verliert.
    this.anchor(this.computePosition());
    this.voice.setLoop(this.activeLoop());
  }

  /** Spielt ab aktueller Position. */
  play(align?: DeckStartAlign): void {
    if (!this.state.buffer || !this.voice || this.state.playing) return;
    const from = this.state.position >= this.state.duration ? 0 : this.state.position;
    if (!this.startVoice(from, align)) return;
    // Schatten stand in der Pause still und läuft ab jetzt weiter.
    if (this.slipHolds !== 0) this.slipAnchorTime = this.voice.now();
    this.state.playing = true;
    this.startPositionTracking();
    this.notifyPositionChange();
  }

  /** Pausiert an aktueller Position. */
  pause(): void {
    if (this.state.playing) {
      this.reanchorSlip();
      const pos = this.computePosition();
      this.state.position = pos;
      this.anchorPosition = pos;
    }
    this.halt();
    this.notifyPositionChange();
  }

  /** Stoppt und springt zum CUE-Punkt (CDJ-CUE-Verhalten). */
  stopToCue(): void {
    this.halt();
    this.state.position = this.state.cuePoint;
    this.anchorPosition = this.state.cuePoint;
    this.notifyPositionChange();
  }

  /** Stoppt die Stimme, ohne die Position zu verändern. */
  private halt(): void {
    if (this.state.playing) this.voice?.stop();
    this.state.playing = false;
    this.stopPositionTracking();
  }

  /** Wendet eine neue Rate an (re-ankert vorher, damit die Anzeige nicht springt). */
  private applyRate(rate: number): void {
    if (this.state.playing) this.anchor(this.computePosition());
    // Schatten mit der alten Rate bis jetzt fortschreiben (Rate = Tempo, auch mit Key Lock).
    this.reanchorSlip();
    this.state.rate = clampRate(rate);
    if (this.state.playing) this.voice?.setRate(this.state.rate);
  }

  /** Setzt Rate (Tempo-Fader). 1.0 = normal; Bereich 0.25–4 wie die Stimme. */
  setRate(rate: number): void {
    // Tempo-Fader während Scratch: nur die Rückkehr-Rate merken.
    if (this.scratchBaselineRate !== null) { this.reanchorSlip(); this.scratchBaselineRate = clampRate(rate); return; }
    if (this.nudgeBaselineRate !== null) {
      // Tempo-Fader während eines Nudges: neue Basis, Nudge-Offset bleibt.
      const factor = this.state.rate / this.nudgeBaselineRate;
      this.nudgeBaselineRate = clampRate(rate);
      this.applyRate(this.nudgeBaselineRate * factor);
      return;
    }
    this.applyRate(rate);
  }

  /** Temporärer Rate-Wechsel für Jogwheel-Nudge (± wenige Prozent). Wird danach zurückgestellt. */
  private nudgeBaselineRate: number | null = null;
  nudge(rateOffset: number): void {
    if (rateOffset === 0) {
      if (this.nudgeBaselineRate !== null) {
        const originalRate = this.nudgeBaselineRate;
        this.nudgeBaselineRate = null;
        this.applyRate(originalRate);
      }
      return;
    }
    if (this.nudgeBaselineRate === null) this.nudgeBaselineRate = this.state.rate;
    this.applyRate(this.nudgeBaselineRate * (1 + rateOffset));
  }

  /** Springt zu absoluter Position (Sekunden). */
  seek(position: number): void {
    if (!Number.isFinite(position)) return;
    const clamped = Math.max(0, Math.min(this.state.duration, position));
    if (this.state.playing) {
      // Die Stimme startet neu an der Zielstelle (eine Stimme pro Kanal: kein Stapeln).
      if (!this.startVoice(clamped)) {
        this.halt();
        this.anchor(clamped);
      }
    } else {
      this.anchor(clamped);
    }
    this.notifyPositionChange();
  }

  /** Setzt Position (ohne Playing-Status zu ändern) - für Session-Wiederherstellung. */
  setPosition(position: number): void {
    this.seek(position);
  }

  /** Hot Cue setzen (keine Aktion, nur Position speichern). */
  setHotCue(index: number, position: number, _clearExisting = true): void {
    if (index < 0 || index >= 8) return;
    const label = String.fromCharCode(65 + index);
    const existing = this.state.hotCues.find(h => h.label === label);
    if (existing) {
      existing.position = position;
    } else {
      this.state.hotCues.push({ position, label });
    }
    this.notifyPositionChange();
  }

  /** CUE-Punkt setzen oder zum CUE springen + pausieren. */
  cue(): void {
    if (!this.state.buffer) return;

    if (this.state.playing) {
      this.stopToCue();
      return;
    }
    this.state.cuePoint = this.state.position;
    this.notifyPositionChange();
  }

  /** Hot Cue A–H setzen/auslösen (index 0–7). */
  hotCue(index: number, action: 'set' | 'jump' | 'delete'): void {
    if (index < 0 || index >= 8) return;

    const label = String.fromCharCode(65 + index);

    if (action === 'set') {
      const at = this.currentPosition();
      const existing = this.state.hotCues.find(h => h.label === label);
      if (existing) {
        existing.position = at;
      } else {
        this.state.hotCues.push({ position: at, label });
      }
    } else if (action === 'jump') {
      const cue = this.state.hotCues.find(h => h.label === label);
      if (cue) this.seek(cue.position);
    } else if (action === 'delete') {
      this.state.hotCues = this.state.hotCues.filter(h => h.label !== label);
    }
    this.notifyPositionChange();
  }

  /** Loop In/Out setzen. */
  setLoopIn(): void {
    const at = this.currentPosition();
    if (!this.state.currentLoop) {
      this.state.currentLoop = { start: at, end: 0, enabled: false };
    } else {
      this.state.currentLoop.start = at;
    }
  }

  setLoopOut(): void {
    if (this.state.currentLoop) {
      const at = this.currentPosition();
      if (at <= this.state.currentLoop.start) return;
      this.holdPosition();
      this.state.currentLoop.end = at;
      this.state.currentLoop.enabled = true;
      this.applyLoop();
    }
  }

  /**
   * Loop aus der Mixer-Session übernehmen (D4) oder `null` = kein Loop.
   * Läuft das Deck, geht der Bereich sofort sample-genau an die Stimme.
   */
  restoreLoop(loop: { start: number; end: number; enabled: boolean } | null): void {
    this.holdPosition();
    this.state.currentLoop = loop ? { start: loop.start, end: loop.end, enabled: loop.enabled && loop.end > loop.start } : null;
    this.applyLoop();
  }

  /** Loop aktivieren/deaktivieren (Reloop/Exit). */
  toggleLoop(): void {
    if (this.state.currentLoop && this.state.currentLoop.enabled) {
      // Vor dem Abschalten ankern: die Anzeige behält die Stelle im Umlauf.
      this.holdPosition();
      this.state.currentLoop.enabled = false;
    } else if (this.state.currentLoop) {
      this.state.currentLoop.enabled = true;
    }
    this.applyLoop();
  }

  /** Loop Größe halbieren (wenn aktiv). */
  loopHalf(): void {
    if (!this.state.currentLoop?.enabled) return;
    this.holdPosition();
    const duration = this.state.currentLoop.end - this.state.currentLoop.start;
    const half = duration / 2;
    this.state.currentLoop.end = this.state.currentLoop.start + half;
    this.applyLoop();
  }

  /** Loop-Länge verdoppeln (wenn aktiv, höchstens bis Trackende). */
  loopDouble(): void {
    if (!this.state.currentLoop?.enabled) return;
    this.holdPosition();
    const currentDuration = this.state.currentLoop.end - this.state.currentLoop.start;
    const maxDuration = this.state.duration * 2;
    const newDuration = Math.min(currentDuration * 2, maxDuration);
    this.state.currentLoop.end = this.state.currentLoop.start + newDuration;
    if (this.state.currentLoop.end > this.state.duration) {
      this.state.currentLoop.end = this.state.duration;
    }
    this.applyLoop();
  }

  /**
   * Auto-Loop für n Beats (1/2/4/8/16) auf dem Beatgrid.
   * Wie am CDJ beginnt die Loop am letzten Beat an oder vor der aktuellen
   * Position; die Wiedergabe springt dabei nicht (vorher: Sprung zum nächsten Beat).
   */
  autoLoop(beats: number, beatPositions: number[]): void {
    if (!this.state.buffer || beatPositions.length < 2 || beats <= 0) return;

    const currentPos = this.currentPosition();
    let startIdx = -1;
    for (let i = 0; i < beatPositions.length; i++) {
      if (beatPositions[i] <= currentPos + 1e-9) startIdx = i;
      else break;
    }
    if (startIdx === -1 || startIdx + beats >= beatPositions.length) return;

    const startPos = beatPositions[startIdx];
    const endPos = beatPositions[startIdx + beats];
    if (endPos <= startPos) return;

    this.holdPosition();
    this.state.currentLoop = { start: startPos, end: endPos, enabled: true };
    this.applyLoop();
  }

  /** Beat Jump ± Beats. */
  beatJump(beats: number, bpm: number): void {
    if (!this.state.buffer) return;
    const beatDuration = 60 / bpm;
    if (!(bpm > 0)) return;
    // Über das Loop-Ende hinaus zählt der Sprung im Loop weiter. Vor `seek` wickeln:
    // dessen Grenze am Titelende würde den Rest des Sprungs sonst abschneiden.
    this.seek(DeckPlayer.wrapInLoop(this.currentPosition() + beats * beatDuration, this.activeLoop()));
  }

  /** Slip-Mode umschalten. Ausschalten verwirft einen laufenden Schatten. */
  setSlipMode(enabled: boolean): void {
    this.state.slipMode = enabled === true;
    if (this.state.slipMode || this.slipHolds === 0) return;
    this.holdPosition();
    const loopPaused = (this.slipHolds & SLIP_HOTCUE) !== 0;
    this.slipHolds = 0;
    if (loopPaused && this.state.playing) this.voice?.setLoop(this.activeLoop());
  }

  /** Schattenposition (Slip), `null` ohne laufende Slip-Aktion. */
  getSlipPosition(): number | null {
    if (this.slipHolds === 0) return null;
    // Schatten läuft mit der Deck-Rate, beim Scratch mit der Rate vor dem Scratch.
    const run = this.state.playing && this.voice ? (this.voice.now() - this.slipAnchorTime) * (this.scratchBaselineRate ?? this.state.rate) : 0;
    return Math.max(0, Math.min(this.state.duration, this.slipAnchorPos + run));
  }

  /** Schatten auf jetzt fortschreiben (vor Rate-Wechsel und Pause). */
  private reanchorSlip(): void {
    const pos = this.getSlipPosition();
    if (pos === null) return;
    this.slipAnchorPos = pos;
    this.slipAnchorTime = this.voice ? this.voice.now() : 0;
  }

  /** Startet den Schatten an der aktuellen Position (nur mit Slip an). */
  private beginSlip(reason: number): void {
    if (!this.state.slipMode || !this.state.buffer || (this.slipHolds & reason)) return;
    if (this.slipHolds === 0) {
      this.slipAnchorPos = this.currentPosition();
      this.slipAnchorTime = this.voice ? this.voice.now() : 0;
    }
    this.slipHolds |= reason;
  }

  /**
   * Beendet eine Slip-Aktion und springt an die Schattenposition, sobald nichts
   * mehr gehalten wird. Läuft dabei noch eine Slip-Loop, geht es im Loop an der
   * Stelle weiter, an der er ohne die Aktion stünde; der Schatten läuft weiter.
   */
  private endSlip(reason: number): void {
    if (!(this.slipHolds & reason)) return;
    const target = this.getSlipPosition();
    this.slipHolds &= ~reason;
    if ((this.slipHolds & ~SLIP_LOOP) !== 0 || target === null) return;
    this.seek(DeckPlayer.wrapInLoop(target, this.activeLoop()));
  }

  /** Hot Cue halten (Slip): springt an `position`, der Schatten läuft weiter. */
  hotCueHold(position: number): void {
    this.beginSlip(SLIP_HOTCUE);
    this.seek(position);
  }

  /** Hot Cue loslassen: mit Slip weiter an der Schattenposition. */
  hotCueRelease(): void {
    this.endSlip(SLIP_HOTCUE);
  }

  /**
   * Jog-Scratch (E4/G3): Teller oben berührt. Merkt die Rate, startet die
   * Slip-Klammer; `scratchRate` setzt die Rate aus der Jog-Bewegung,
   * `scratchEnd` stellt die Rate zurück und springt mit Slip an den Schatten.
   * Die Rate geht über die vorhandene Rate-Nachricht der Stimme (keine
   * Allokation im Audio-Prozess); rückwärts kann die Stimme nicht – die Rate
   * wird auf den Stimmbereich 0,25–4 geklemmt.
   */
  private scratchBaselineRate: number | null = null;
  scratchStart(): void {
    if (this.scratchBaselineRate === null) this.scratchBaselineRate = this.nudgeBaselineRate ?? this.state.rate;
    this.beginSlip(SLIP_SCRATCH);
  }

  scratchRate(rate: number): void {
    if (this.scratchBaselineRate === null || !Number.isFinite(rate)) return;
    this.applyRate(rate);
  }

  isScratching(): boolean {
    return this.scratchBaselineRate !== null;
  }

  scratchEnd(): void {
    if (this.scratchBaselineRate !== null) {
      const base = this.scratchBaselineRate;
      this.reanchorSlip(); // Schatten bis jetzt mit der Vor-Scratch-Rate
      this.scratchBaselineRate = null;
      this.nudgeBaselineRate = null;
      this.applyRate(base);
    }
    this.endSlip(SLIP_SCRATCH);
  }

  /** Key Lock (Master Tempo) umschalten. */
  setKeyLock(enabled: boolean): void {
    // F2: die V2-Sample-Stimme dehnt per WSOLA (`keyLockStretcher.ts`);
    // Umschalten blendet im Sink über, ohne Neustart der Quelle.
    this.state.keyLock = enabled;
    this.voice?.setKeyLock(enabled);
  }

  /** Position jetzt (laufend aus der Audio-Uhr, sonst die gespeicherte). */
  private currentPosition(): number {
    return this.state.playing ? this.computePosition() : this.state.position;
  }

  /**
   * Berechnet die aktuelle Tonhöheverschiebung in Halbtönen basierend auf der Rate.
   * Rate < 1 = tiefer, Rate > 1 = höher. Gilt auch mit Key Lock, solange
   * der V2-Pfad keinen Time-Stretch hat (die Anzeige zeigt, was klingt).
   */
  getPitchSemitones(): number {
    return pitchShiftSemitones(this.state.rate);
  }

  /**
   * Berechnet die aktuelle Tonhöheverschiebung in Cent (1/100 einer Halbtone).
   */
  getPitchCents(): number {
    return pitchShiftCents(this.state.rate);
  }

  /**
   * Gibt die aktuelle effektive BPM des Tracks zurück (Track-BPM × Rate).
   */
  getEffectiveBpm(): number {
    if (!this.state.trackBpm) return 0;
    return this.state.trackBpm * this.state.rate;
  }

  /**
   * Gibt die aktuelle Tonart (Camelot-Wert) für die aktuelle Rate zurück.
   * Ohne Key Lock verschiebt sich die Tonart um 12×log2(rate) Halbtöne.
   */
  getEffectiveKey(): string | undefined {
    if (!this.state.trackKey) return this.state.trackKey;
    
    // Tonhöheneintrag für Camelot-Wheel (alle 12 Halbtöne nach oben)
    const CAMELOT_ORDER = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
    const CAMELOT_MINOR = ['8A', '3A', '10A', '5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A'];
    
    const key = this.state.trackKey;
    const isMinor = key.toUpperCase().endsWith('A');
    const order = isMinor ? CAMELOT_MINOR : CAMELOT_ORDER;
    // Vorher wurde die Nummer ohne Buchstaben gesucht ("8" in ["8B", …]) und
    // nie gefunden – die Tonart blieb bei jeder Rate unverändert.
    const baseIdx = order.indexOf(key.toUpperCase());
    
    if (baseIdx === -1) return key;
    
    // Berechne Verschiebung in Halbtönen
    const semitones = Math.round(pitchShiftSemitones(this.state.rate));
    const shift = ((semitones % 12) + 12) % 12;
    
    return order[(baseIdx + shift) % 12];
  }

  /**
   * Gibt die aktuelle Tonart als Notenname (z.B. "Am", "F#m") zurück.
   */
  getEffectiveNote(): string | undefined {
    if (!this.state.trackNote) return this.state.trackNote;
    
    const NOTE_NAMES_SHARP = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
    const note = this.state.trackNote.replace(/m$|MAJOR$/i, '');
    const isMinor = note.toLowerCase().includes('m') || this.state.trackNote.toLowerCase().endsWith('m');
    const baseNote = isMinor ? note.replace(/m/i, '').toUpperCase() : note.toUpperCase();
    const baseIdx = NOTE_NAMES_SHARP.indexOf(baseNote);
    
    if (baseIdx === -1) return this.state.trackNote;
    
    const semitones = Math.round(pitchShiftSemitones(this.state.rate));
    const shift = ((semitones % 12) + 12) % 12;
    const newIdx = (baseIdx + shift) % 12;
    
    return NOTE_NAMES_SHARP[newIdx] + (isMinor ? 'm' : '');
  }

  /** Setzt Track-Metadaten (BPM, Key, Note) für die Anzeige. */
  setTrackMetadata(bpm: number, key: string, note: string): void {
    this.state.trackBpm = bpm;
    this.state.trackKey = key;
    this.state.trackNote = note;
  }

  /** Callbacks für UI-Updates. */
  setPositionChangeCallback(callback: (pos: number) => void): void {
    this.onPositionChangeCb = callback;
  }

  setEndedCallback(callback: () => void): void {
    this.onEndedCb = callback;
  }

  /** Aktuelle Position (für UI), laufend aus der Audio-Uhr. */
  getPosition(): number {
    return this.currentPosition();
  }

  /** Cue-Punkt direkt setzen (Session-Wiederherstellung). */
  setCuePoint(position: number): void {
    if (!Number.isFinite(position) || position < 0) return;
    this.state.cuePoint = Math.min(position, this.state.duration || position);
  }

  /** Aktueller Zustand (read-only). */
  getState(): Readonly<DeckState> {
    return this.state;
  }

  /** Bereinigung. */
  dispose(): void {
    this.halt();
    this.voice = null;
    this.nudgeBaselineRate = null;
    this.scratchBaselineRate = null;
    this.slipHolds = 0;
    this.state = this.getInitialState();
  }

  // Private Methoden

  private startPositionTracking(): void {
    this.stopPositionTracking();
    this.positionInterval = setInterval(() => {
      if (!this.state.playing || !this.state.buffer) return;
      const pos = this.computePosition();
      // Ohne Loop endet die Stimme im Worklet am Sampleende von selbst.
      if (!this.activeLoop() && pos >= this.state.duration) {
        this.handleEnded();
        return;
      }
      this.state.position = pos;
      this.notifyPositionChange();
    }, 50); // 20 Hz Update
  }

  private stopPositionTracking(): void {
    if (this.positionInterval) {
      clearInterval(this.positionInterval);
      this.positionInterval = null;
    }
  }

  private notifyPositionChange(): void {
    if (this.onPositionChangeCb) {
      this.onPositionChangeCb(this.state.position);
    }
  }

  private handleEnded(): void {
    this.voice?.stop();
    this.state.playing = false;
    this.state.position = this.state.duration;
    this.stopPositionTracking();
    this.notifyPositionChange();
    if (this.onEndedCb) this.onEndedCb();
  }
}

/** Factory für zwei Decks (L + R). */
export function createDeckPlayers(): { L: DeckPlayer; R: DeckPlayer } {
  return {
    L: new DeckPlayer('L'),
    R: new DeckPlayer('R'),
  };
}