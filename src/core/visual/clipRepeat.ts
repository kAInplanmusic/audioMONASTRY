/**
 * audioMONASTRY · VisualMONK – V8.4 Beat-Repeat, Freeze, Stutter und BPM-gekoppeltes Clip-Tempo
 * =============================================================================================
 * Gilt für Clips (Videos). Zwei Dinge laufen automatisch:
 *  - Clip-Tempo folgt der BPM (Bezugstempo des Clips, Standard 120; auf eine Oktave 0,75…1,5 gefaltet, geglättet).
 *  - Gelegentlich (nicht ständig) greift ein Ereignis auf Taktbeginn: Freeze (Standbild) oder Stutter
 *    (Positionssprung zurück auf die Startposition im Raster ¼, ⅛ oder 1/16 Note). Danach springt der Clip auf die
 *    Position, die er ohne Ereignis hätte – der Clip bleibt im Takt.
 * Entscheidungen sind geseedet. Der Kern ist rein (kein DOM); `applyClipAction` überträgt das Ergebnis auf ein <video>.
 */
import { hash01, mulberry32, hashU32, pickWeighted } from './visRng';
import type { AudioFeatures } from './types';

export type ClipMode = 'play' | 'freeze' | 'stutter';
export const STUTTER_DIVISIONS: readonly number[] = [4, 8, 16];

export interface ClipAction {
  mode: ClipMode;
  /** Wiedergabegeschwindigkeit (im Freeze unerheblich). */
  rate: number;
  /** Sprungziel in Sekunden; NaN = kein Sprung in diesem Frame. */
  seekTo: number;
  /** Video anhalten (Freeze). */
  pause: boolean;
  /** Raster-Teilung 4/8/16 (nur Stutter), sonst 0. */
  division: number;
}

export const createClipAction = (): ClipAction => ({ mode: 'play', rate: 1, seekTo: Number.NaN, pause: false, division: 0 });

/** Ereignis-Wahrscheinlichkeit je Taktbeginn und Phase. */
const EVENT_CHANCE: Record<string, number> = { build: 0.15, trance: 0.15, peak: 0.35, release: 0.05 };
/** Mindestabstand zwischen Ereignissen (Schläge) – bei maximal 4 Schlägen Dauer bleibt der Anteil ≤ 1/3. */
const MIN_GAP_BEATS = 8;
const DIV_WEIGHTS: Record<string, ReadonlyArray<readonly [number, number]>> = {
  build: [[4, 3], [8, 1], [16, 0]],
  trance: [[4, 2], [8, 2], [16, 1]],
  peak: [[4, 1], [8, 3], [16, 3]],
  release: [[4, 3], [8, 1], [16, 0]],
};

/** Bezugstempo → Faktor, auf eine Oktave 0,75…1,5 gefaltet. */
export function coupledRate(bpm: number, clipBpm = 120): number {
  if (!(bpm > 0) || !(clipBpm > 0)) return 1;
  let r = bpm / clipBpm;
  let guard = 0;
  while (r < 0.75 && guard++ < 6) r *= 2;
  while (r > 1.5 && guard++ < 12) r /= 2;
  return r;
}

export class ClipRepeat {
  private rate = 1;
  private lastS = -1;
  private beat = 0;
  private lastBeatPhase = -1;
  private beatsSinceEvent = MIN_GAP_BEATS;
  private mode: ClipMode = 'play';
  private anchorS = 0;
  private startedBeat = 0;
  private lenBeats = 0;
  private division = 8;
  private startedS = 0;
  private lastK = -1;
  private sceneKey = '';
  private eventIndex = 0;
  /** Zählt Ereignisse (Tests/Diagnose). */
  events = 0;

  constructor(private readonly seed: number) {}

  /**
   * `clipPosS` = aktuelle Videoposition; `bpm` aus den Features. Schreibt in `out` (wiederverwendet).
   * Ereignisse beginnen nur auf Taktbeginn (jeder 4. Schlag), und nur mit bekannter Schlagphase.
   */
  step(f: AudioFeatures, timeS: number, phaseId: string, sceneKey: string, clipPosS: number, out: ClipAction, clipBpm = 120): ClipAction {
    const dt = this.lastS < 0 ? 0 : Math.min(0.5, Math.max(0, timeS - this.lastS));
    this.lastS = timeS;
    out.seekTo = Number.NaN;
    out.pause = false;
    out.division = 0;

    // Tempokopplung (geglättet); im Auflösungs-Zustand halbe Geschwindigkeit.
    let target = coupledRate(f.bpm, clipBpm);
    if (phaseId === 'release') target = Math.max(0.25, target * 0.5);
    this.rate += (target - this.rate) * (1 - Math.exp(-dt / 0.8));
    out.rate = this.rate;

    if (sceneKey !== this.sceneKey) {
      this.sceneKey = sceneKey;
      this.mode = 'play';
      this.beatsSinceEvent = MIN_GAP_BEATS;
    }

    // Schlagzähler aus der Schlagphase.
    let beatEdge = false;
    if (typeof f.beatPhase === 'number' && Number.isFinite(f.beatPhase)) {
      if (this.lastBeatPhase >= 0 && f.beatPhase < this.lastBeatPhase - 0.5) {
        this.beat += 1;
        this.beatsSinceEvent += 1;
        beatEdge = true;
      }
      this.lastBeatPhase = f.beatPhase;
    }
    const beatLenS = 60 / (f.bpm > 0 ? f.bpm : 120);

    if (this.mode === 'play') {
      if (beatEdge && this.beat % 4 === 0 && this.beatsSinceEvent >= MIN_GAP_BEATS && Number.isFinite(clipPosS)) {
        const rng = mulberry32(hashU32(this.seed, `clip|${sceneKey}|${this.eventIndex++}`));
        if (rng() < (EVENT_CHANCE[phaseId] ?? 0.15) * (0.5 + hash01(this.seed, 'clip-affinity|' + sceneKey))) {
          const freeze = rng() < 0.3;
          this.mode = freeze ? 'freeze' : 'stutter';
          this.anchorS = clipPosS;
          this.startedBeat = this.beat;
          this.startedS = timeS;
          this.lastK = -1;
          this.lenBeats = freeze ? (rng() < 0.5 ? 1 : 2) : (rng() < 0.5 ? 2 : 4);
          this.division = pickWeighted(DIV_WEIGHTS[phaseId] ?? DIV_WEIGHTS.trance, rng());
          this.events += 1;
        }
      }
    } else {
      const done = beatEdge && this.beat - this.startedBeat >= this.lenBeats;
      if (done) {
        // Zurück auf die Position, die der Clip ohne Ereignis hätte (bleibt im Takt).
        out.seekTo = this.anchorS + (timeS - this.startedS) * this.rate;
        this.mode = 'play';
        this.beatsSinceEvent = 0;
      }
    }

    out.mode = this.mode;
    if (this.mode === 'freeze') {
      out.pause = true;
      if (this.lastK < 0) { this.lastK = 0; out.seekTo = this.anchorS; }
    } else if (this.mode === 'stutter') {
      const segS = (beatLenS * 4) / this.division;
      const k = Math.floor((timeS - this.startedS) / Math.max(0.01, segS));
      out.division = this.division;
      if (k !== this.lastK) {
        this.lastK = k;
        out.seekTo = this.anchorS;
      }
    }
    return out;
  }
}

/** Überträgt eine Aktion auf ein Video (nur bei Änderung schreiben, damit keine unnötigen Seeks/Rate-Resets entstehen). */
export function applyClipAction(video: { paused: boolean; playbackRate: number; currentTime: number; duration: number; pause(): void; play(): Promise<void> | void }, a: ClipAction): void {
  if (Math.abs(video.playbackRate - a.rate) > 0.01) video.playbackRate = Math.min(4, Math.max(0.0625, a.rate));
  if (a.pause) {
    if (!video.paused) video.pause();
  } else if (video.paused) {
    try { void video.play(); } catch { /* Autoplay verweigert */ }
  }
  if (Number.isFinite(a.seekTo)) {
    const d = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Number.POSITIVE_INFINITY;
    video.currentTime = Math.max(0, d === Number.POSITIVE_INFINITY ? a.seekTo : a.seekTo % d);
  }
}

