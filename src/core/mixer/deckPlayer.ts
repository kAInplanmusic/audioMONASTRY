/**
 * DeckPlayer – eigenständiger Abspielkopf pro DJ-Deck.
 * Verwendet native Web Audio API (AudioBufferSourceNode, GainNode, WaveShaperNode).
 * Unabhängig vom globalen Tone.Transport; jeder Deck hat eigenen Buffer, Position, Rate, Play/Pause.
 */
import type { TrackType } from '../../types';
import { getTimeStretchBlobUrl, pitchShiftCents, pitchShiftSemitones } from '../../core/audio/worklets/timeStretchWorklet';

export interface DeckCuePoint {
  position: number; // Sekunden im Sample
  label?: string;
}

export interface DeckHotCue {
  position: number; // Sekunden im Sample
  label: string; // A–H
}

export interface DeckLoop {
  start: number; // Sekunden
  end: number;   // Sekunden
  enabled: boolean;
}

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
  keyLock: boolean;       // Key Lock (Master Tempo) aktiv
  /** Camelot Key des Tracks (z.B. "8A", "12B") */
  trackKey?: string;
  /** Grundton (z.B. "Am", "F#m") */
  trackNote?: string;
  /** BPM des Tracks */
  trackBpm?: number;
}

export class DeckPlayer {
  private sourceNode: AudioBufferSourceNode | null = null;
  private gainNode: GainNode | null = null;
  private destinationNode: AudioNode | null = null;
  private state: DeckState = this.getInitialState();
  private onPositionChangeCb: ((pos: number) => void) | null = null;
  private onEndedCb: (() => void) | null = null;
  private positionInterval: ReturnType<typeof setInterval> | null = null;
  private readonly deckId: 'L' | 'R';
  private startTime = 0;
  private pausePosition = 0;
  private ctx: AudioContext | null = null;
  private timeStretchNode: AudioWorkletNode | null = null;

  constructor(deckId: 'L' | 'R') {
    this.deckId = deckId;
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

  /** Setzt den AudioContext (wird von der AudioEngine bereitgestellt). */
  setAudioContext(ctx: AudioContext): void {
    this.ctx = ctx;
  }

  /** Setzt den Ausgang (Kanal-Routing von der AudioEngine). */
  setDestination(node: AudioNode): void {
    this.destinationNode = node;
  }

  /** Lädt ein Sample in den Deck-Player. */
  async loadSample(buffer: AudioBuffer, trackType: TrackType): Promise<void> {
    // Alten Source bereinigen
    this.stop();

    this.state.buffer = buffer;
    this.state.trackType = trackType;
    this.state.duration = buffer.duration;
    this.state.position = 0;
    this.state.cuePoint = 0;
    this.state.hotCues = [];
    this.state.loops = [];
    this.state.currentLoop = null;
    this.state.rate = 1;

    this.notifyPositionChange();
  }

  /** Spielt ab aktuelle Position. */
  play(): void {
    if (!this.state.buffer || !this.ctx || this.state.playing) return;

    const source = this.ctx.createBufferSource();
    source.buffer = this.state.buffer;
    source.loop = false;
    source.playbackRate.value = 1.0; // Time-stretch handled by worklet
    source.onended = () => {
      this.handleEnded();
    };

    if (this.destinationNode) {
      // GainNode für Lautstärke- und Fade-Out-Steuerung
      this.gainNode = this.ctx.createGain();
      this.gainNode.gain.value = 1;
      
      // Key Lock: Time-Stretch Worklet einfügen
      if (this.state.keyLock) {
        this.ensureTimeStretchNode();
        if (this.timeStretchNode) {
          source.connect(this.timeStretchNode).connect(this.gainNode).connect(this.destinationNode);
        } else {
          source.connect(this.gainNode).connect(this.destinationNode);
        }
      } else {
        source.connect(this.gainNode).connect(this.destinationNode);
      }
    } else {
      source.connect(this.ctx.destination);
    }

    source.start(0, this.state.position);
    this.sourceNode = source;
    this.state.playing = true;
    this.startTime = this.ctx.currentTime - this.state.position / this.state.rate;
    this.startPositionTracking();
  }

  /** Pausiert an aktueller Position. */
  pause(): void {
    this.stop();
    // Position beibehalten, aber Status auf paused setzen
  }

  /** Stoppt und springt zum CUE-Punkt (CDJ-CUE-Verhalten). */
  stopToCue(): void {
    this.state.playing = false;
    this.state.position = this.state.cuePoint;
    this.pausePosition = this.state.cuePoint;
    this.stop();
    this.notifyPositionChange();
  }

  private stop(): void {
    if (this.sourceNode) {
      try {
        this.sourceNode.stop();
      } catch {}
      this.sourceNode = null;
    }
    this.state.playing = false;
    this.stopPositionTracking();
  }

  /** Setzt Rate (Tempo-Fader). 1.0 = normal. */
  setRate(rate: number): void {
    this.state.rate = Math.max(0.1, Math.min(4, rate));
    if (this.state.keyLock && this.timeStretchNode) {
      // Time-stretch worklet steuert die Rate, Source bleibt bei 1.0
      this.timeStretchNode.port.postMessage({ rate: this.state.rate });
    } else if (this.sourceNode) {
      this.sourceNode.playbackRate.setValueAtTime(this.state.rate, this.ctx!.currentTime);
    }
  }

  /** Temporärer Rate-Wechsel für Jogwheel-Nudge (± wenige Prozent). Wird danach zurückgestellt. */
  private nudgeBaselineRate: number | null = null;
  nudge(rateOffset: number): void {
    if (rateOffset === 0) {
      // Restore to baseline
      if (this.nudgeBaselineRate !== null) {
        const originalRate = this.nudgeBaselineRate;
        this.nudgeBaselineRate = null;
        this.state.rate = originalRate;
        if (this.sourceNode) {
          this.sourceNode.playbackRate.setValueAtTime(originalRate, this.ctx!.currentTime);
        }
      }
      return;
    }
    // Establish baseline on first nudge
    if (this.nudgeBaselineRate === null) {
      this.nudgeBaselineRate = this.state.rate;
    }
    // Apply offset relative to baseline
    const newRate = Math.max(0.1, Math.min(4, this.nudgeBaselineRate * (1 + rateOffset)));
    this.state.rate = newRate;
    if (this.sourceNode) {
      this.sourceNode.playbackRate.setValueAtTime(newRate, this.ctx!.currentTime);
    }
  }

  /** Springt zu absoluter Position (Sekunden). */
  seek(position: number): void {
    const clamped = Math.max(0, Math.min(this.state.duration, position));
    const wasPlaying = this.state.playing;

    if (wasPlaying && this.ctx) {
      // Erstellen wir einen neuen Source mit neuer Startposition
      const source = this.ctx.createBufferSource();
      source.buffer = this.state.buffer!;
      source.loop = false;
      source.playbackRate.value = 1.0; // Time-stretch handled by worklet
      source.onended = () => {
        this.handleEnded();
      };

      if (this.gainNode && this.destinationNode) {
        // Key Lock: Time-Stretch Worklet einfügen
        if (this.state.keyLock && this.timeStretchNode) {
          source.connect(this.timeStretchNode).connect(this.gainNode).connect(this.destinationNode);
        } else {
          source.connect(this.gainNode).connect(this.destinationNode);
        }
      } else {
        source.connect(this.ctx.destination);
      }

      source.start(0, clamped);
      this.sourceNode = source;
      this.startTime = this.ctx.currentTime - clamped / this.state.rate;
    }

    this.state.position = clamped;
    this.pausePosition = clamped;

    if (!wasPlaying) {
      this.stop();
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
      this.seek(this.state.cuePoint);
      this.pause();
    } else {
      this.state.cuePoint = this.state.position;
    }
    this.notifyPositionChange();
  }

  /** Hot Cue A–H setzen/auslösen (index 0–7). */
  hotCue(index: number, action: 'set' | 'jump' | 'delete'): void {
    if (index < 0 || index >= 8) return;

    const label = String.fromCharCode(65 + index);

    if (action === 'set') {
      const existing = this.state.hotCues.find(h => h.label === label);
      if (existing) {
        existing.position = this.state.position;
      } else {
        this.state.hotCues.push({ position: this.state.position, label });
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
    if (!this.state.currentLoop) {
      this.state.currentLoop = { start: this.state.position, end: 0, enabled: false };
    } else {
      this.state.currentLoop.start = this.state.position;
    }
  }

  setLoopOut(): void {
    if (this.state.currentLoop) {
      this.state.currentLoop.end = this.state.position;
      this.state.currentLoop.enabled = true;
    }
  }

  /** Loop aktivieren/deaktivieren (Reloop/Exit). */
  toggleLoop(): void {
    if (this.state.currentLoop && this.state.currentLoop.enabled) {
      this.state.currentLoop.enabled = false;
      // Wenn Slip-Mode aktiv, Position nach Loop-Ende anpassen
      if (this.state.slipMode && this.sourceNode) {
        // Warte auf Ende der aktuellen Schleife und spring zurück
      }
    } else if (this.state.currentLoop) {
      this.state.currentLoop.enabled = true;
    }
  }

  /** Loop Größe halbieren (wenn aktiv). */
  loopHalf(): void {
    if (!this.state.currentLoop?.enabled) return;
    const duration = this.state.currentLoop.end - this.state.currentLoop.start;
    const half = duration / 2;
    this.state.currentLoop.end = this.state.currentLoop.start + half;
  }

  /** Loop Größe verdoppeln (wenn aktiv, max 2x Lautstärke). */
  loopDouble(): void {
    if (!this.state.currentLoop?.enabled) return;
    const currentDuration = this.state.currentLoop.end - this.state.currentLoop.start;
    const maxDuration = this.state.duration * 2;
    const newDuration = Math.min(currentDuration * 2, maxDuration);
    this.state.currentLoop.end = this.state.currentLoop.start + newDuration;
    if (this.state.currentLoop.end > this.state.duration) {
      this.state.currentLoop.end = this.state.duration;
    }
  }

  /** Auto-Loop für n Beats (1/2/4/8/16) auf Beatgrid. */
  autoLoop(beats: number, beatPositions: number[]): void {
    if (!this.state.buffer || beatPositions.length < 2) return;
    
    const currentPos = this.state.position;
    // Nächstes Beat-Grid finden
    let startPos = currentPos;
    for (const bp of beatPositions) {
      if (bp > currentPos) {
        startPos = bp;
        break;
      }
    }
    
    // End-Position berechnen
    const startIdx = beatPositions.indexOf(startPos);
    if (startIdx === -1 || startIdx + beats >= beatPositions.length) return;
    
    const endPos = beatPositions[startIdx + beats];
    if (endPos <= startPos) return;
    
    this.state.currentLoop = {
      start: startPos,
      end: endPos,
      enabled: true
    };
    this.seek(startPos);
  }

  /** Beat Jump ± Beats. */
  beatJump(beats: number, bpm: number): void {
    if (!this.state.buffer) return;
    const beatDuration = 60 / bpm;
    this.seek(this.state.position + beats * beatDuration);
  }

  /** Slip-Mode umschalten. */
  setSlipMode(enabled: boolean): void {
    this.state.slipMode = enabled;
  }

  /** Key Lock (Master Tempo) umschalten. */
  setKeyLock(enabled: boolean): void {
    const wasEnabled = this.state.keyLock;
    this.state.keyLock = enabled;
    
    if (enabled && !wasEnabled) {
      // Key Lock aktivieren - Time-Stretch Worklet laden
      this.ensureTimeStretchNode();
    } else if (!enabled && wasEnabled) {
      // Key Lock deaktivieren - Time-Stretch Worklet wird beim nächsten play() nicht mehr genutzt
      // Node bleibt geladen für schnelle Reaktivierung
    }
    
    // Bei aktivem Spiel: neu verbinden mit/ohne Worklet
    if (this.state.playing && this.ctx) {
      this.stop();
      this.play();
    }
  }

  /**
   * Berechnet die aktuelle Tonhöheverschiebung in Halbtönen basierend auf der Rate.
   * Ohne Key Lock: Negative Rate = niedrere Tonhöhe, Positive Rate = höhere Tonhöhe
   * Mit Key Lock: Bleibt bei 0 (Pitch wird nicht verändert)
   */
  getPitchSemitones(): number {
    if (this.state.keyLock) return 0;
    return pitchShiftSemitones(this.state.rate);
  }

  /**
   * Berechnet die aktuelle Tonhöheverschiebung in Cent (1/100 einer Halbtone).
   */
  getPitchCents(): number {
    if (this.state.keyLock) return 0;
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
    if (!this.state.trackKey || this.state.keyLock) return this.state.trackKey;
    
    // Tonhöheneintrag für Camelot-Wheel (alle 12 Halbtöne nach oben)
    const CAMELOT_ORDER = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
    const CAMELOT_MINOR = ['8A', '3A', '10A', '5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A'];
    
    const key = this.state.trackKey;
    const isMinor = key.endsWith('A');
    const baseKey = key.replace(/[AB]$/, '');
    const order = isMinor ? CAMELOT_MINOR : CAMELOT_ORDER;
    const baseIdx = order.indexOf(baseKey);
    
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
    if (!this.state.trackNote || this.state.keyLock) return this.state.trackNote;
    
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

  /** Stellt sicher, dass der Time-Stretch Worklet geladen ist. */
  private async ensureTimeStretchNode(): Promise<void> {
    if (this.timeStretchNode || !this.ctx) return;
    
    try {
      const blobUrl = getTimeStretchBlobUrl();
      await this.ctx.audioWorklet.addModule(blobUrl);
      this.timeStretchNode = new AudioWorkletNode(this.ctx, 'time-stretch-processor', {
        outputChannelCount: [2],
      });
      // Initial rate setzen
      this.timeStretchNode.port.postMessage({ rate: this.state.rate, keyLock: this.state.keyLock });
    } catch (err) {
      console.warn('[DeckPlayer] Time-Stretch Worklet konnte nicht geladen werden:', err);
      this.timeStretchNode = null;
    }
  }

  /** Speichert den aktuellen Zustand für Session-Persistenz. */
  serialize(): Omit<DeckState, 'buffer'> & { bufferBase64?: string } {
    return {
      trackType: this.state.trackType,
      position: this.state.position,
      duration: this.state.duration,
      rate: this.state.rate,
      playing: this.state.playing,
      cuePoint: this.state.cuePoint,
      hotCues: this.state.hotCues,
      loops: this.state.loops,
      currentLoop: this.state.currentLoop,
      slipMode: this.state.slipMode,
      keyLock: this.state.keyLock,
      trackKey: this.state.trackKey,
      trackNote: this.state.trackNote,
      trackBpm: this.state.trackBpm,
    };
  }

  /** Lädt Zustand aus Session. */
  deserialize(data: ReturnType<DeckPlayer['serialize']>): void {
    this.state.position = data.position ?? 0;
    this.state.duration = data.duration ?? 0;
    this.state.rate = data.rate ?? 1;
    this.state.cuePoint = data.cuePoint ?? 0;
    this.state.hotCues = data.hotCues ?? [];
    this.state.loops = data.loops ?? [];
    this.state.currentLoop = data.currentLoop ?? null;
    this.state.slipMode = data.slipMode ?? false;
    this.state.keyLock = data.keyLock ?? false;
    this.state.trackKey = data.trackKey;
    this.state.trackNote = data.trackNote;
    this.state.trackBpm = data.trackBpm;
  }

  /** Callbacks für UI-Updates. */
  setPositionChangeCallback(callback: (pos: number) => void): void {
    this.onPositionChangeCb = callback;
  }

  setEndedCallback(callback: () => void): void {
    this.onEndedCb = callback;
  }

  /** Aktuelle Position (für UI). */
  getPosition(): number {
    return this.state.position;
  }

  /** Aktueller Zustand (read-only). */
  getState(): Readonly<DeckState> {
    return this.state;
  }

  /** Bereinigung. */
  dispose(): void {
    this.stop();
    if (this.gainNode) {
      this.gainNode.disconnect();
      this.gainNode = null;
    }
    if (this.timeStretchNode) {
      this.timeStretchNode.disconnect();
      this.timeStretchNode = null;
    }
    this.state = this.getInitialState();
  }

  // Private Methoden

  private startPositionTracking(): void {
    this.stopPositionTracking();
    this.positionInterval = setInterval(() => {
      if (this.sourceNode && this.state.buffer && this.ctx) {
        const now = this.ctx.currentTime;
        const elapsed = (now - this.startTime) * this.state.rate;
        this.state.position = Math.min(this.state.duration, this.pausePosition + elapsed);
        this.notifyPositionChange();
        this.checkLoop();
      }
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
    this.state.playing = false;
    this.state.position = this.state.duration;
    this.stopPositionTracking();
    this.notifyPositionChange();
    if (this.onEndedCb) this.onEndedCb();
  }

  private checkLoop(): void {
    if (this.state.currentLoop?.enabled && this.state.position >= (this.state.currentLoop.end || this.state.duration)) {
      this.seek(this.state.currentLoop.start);
    }
  }
}

/** Factory für zwei Decks (L + R). */
export function createDeckPlayers(): { L: DeckPlayer; R: DeckPlayer } {
  return {
    L: new DeckPlayer('L'),
    R: new DeckPlayer('R'),
  };
}