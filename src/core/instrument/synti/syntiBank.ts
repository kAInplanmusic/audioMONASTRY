/**
 * syntisamplerMONK · Klangerzeuger des Plugins im Worklet
 * =======================================================
 * Eine Instanz im V2-Prozessor rechnet alles, was das Plugin spielt: den
 * Schicht-Synth, die 32 Sampler-Pads, die 16 MPC-Pads und deren Muster. Das
 * Ergebnis geht als Stereoquelle auf den Quellkanal des Plugins – Monitor und
 * Backend-Main hören dieselben Samples.
 *
 * Muster laufen hier und nicht in der Oberfläche: Schritte sitzen auf das
 * Sample genau, und ein eingeklapptes Fenster hält die Musik nicht an.
 */
import type { Dx7Patch } from '../fmEngine';
import { LayerSynth, CONTROL_BLOCK } from './layerSynth';
import { PadVoices, type PadSpec } from './padVoices';
import { sanitizePatch, type SyntiPatch } from './patch';
import type { SyntiSample } from './sampleData';
import { SynthFx } from './synthFx';

/** Pad-Plätze: 0–31 Sampler (Bank A, B), 32–47 MPC. */
export const PAD_SLOTS = 48;
export const MPC_SLOT = 32;

export interface PadTrack {
  slot: number;
  /** Anschlag je Schritt, 0 = Pause; Länge = Zahl der Schritte. */
  velocity: number[];
  /** Halbtöne je Schritt. */
  semis?: number[];
  /** 0..1: jeder zweite Schritt kommt um bis zu einen halben Schritt später. */
  swing?: number;
  /** Pad ohne Klang: spielt stattdessen diese MIDI-Note auf dem Synth. */
  note?: number;
}

export interface SyntiPattern {
  /** MIDI-Noten, 0 = Pause. */
  notes: number[];
  /** Notenlänge in Schritten. */
  gate: number;
  tracks: PadTrack[];
}

export type SyntiMessage =
  | { kind: 'tables'; data: Float32Array }
  | { kind: 'sample'; id: string; sample: SyntiSample }
  | { kind: 'drop'; id: string }
  /** Derselbe Klang bekommt eine neue Adresse (Aufnahme liegt jetzt auf dem Server). */
  | { kind: 'rename'; from: string; id: string }
  | { kind: 'patch'; patch: SyntiPatch; fm: (Dx7Patch | null)[] }
  | { kind: 'pads'; pads: (PadSpec | null)[] }
  | { kind: 'pattern'; pattern: SyntiPattern | null }
  /** `gate` in Sekunden: Note löst sich selbst. */
  | { kind: 'note'; on: boolean; note: number; velocity?: number; gate?: number }
  | { kind: 'pad'; on: boolean; slot: number; velocity?: number; semis?: number }
  /** Alles leise; `kill` leert auch Hall und Echo. */
  | { kind: 'stop'; kill?: boolean };

const QUEUE = 64;
/** Unterhalb davon gilt die Quelle als still. */
const SILENCE = 1e-5;

export class SyntiBank {
  readonly left: Float32Array;
  readonly right: Float32Array;
  private readonly synthL: Float32Array;
  private readonly synthR: Float32Array;
  private readonly synth: LayerSynth;
  private readonly pads: PadVoices;
  private readonly fx: SynthFx;
  private readonly samples = new Map<string, SyntiSample>();
  private specs: (PadSpec | null)[] = [];
  private patch = sanitizePatch({});
  private fm: (Dx7Patch | null)[] = [];
  private pattern: SyntiPattern | null = null;
  /** Vorgemerkte Pad-Anschläge (Schrittversatz, Swing): Samples bis zum Einsatz. */
  private readonly dueIn = new Int32Array(QUEUE).fill(-1);
  private readonly dueTrack = new Int32Array(QUEUE);
  private readonly dueStep = new Int32Array(QUEUE);
  private synthTail = 0;

  constructor(private readonly sampleRate: number, blockSize: number) {
    this.left = new Float32Array(blockSize);
    this.right = new Float32Array(blockSize);
    this.synthL = new Float32Array(blockSize);
    this.synthR = new Float32Array(blockSize);
    this.synth = new LayerSynth(sampleRate);
    this.pads = new PadVoices(sampleRate);
    this.fx = new SynthFx(sampleRate);
    this.fx.set(this.patch);
  }

  get voiceCount(): number { return this.synth.activeVoices; }

  handle(m: SyntiMessage): void {
    switch (m.kind) {
      case 'tables': this.synth.setTables(m.data); break;
      case 'sample': this.samples.set(m.id, m.sample); this.applyPatch(); break;
      case 'drop': this.samples.delete(m.id); break;
      case 'rename': {
        const sample = this.samples.get(m.from);
        if (!sample) break;
        this.samples.delete(m.from);
        this.samples.set(m.id, sample);
        this.specs = this.specs.map((s) => (s?.id === m.from ? { ...s, id: m.id } : s));
        break;
      }
      case 'patch': this.patch = m.patch; this.fm = m.fm; this.fx.set(m.patch); this.applyPatch(); break;
      case 'pads': {
        // Ein laufender Loop, dessen Schalter aus geht oder dessen Klang wechselt, endet sofort.
        for (let i = 0; i < PAD_SLOTS; i++) {
          const next = m.pads[i];
          if (this.pads.isLooping(i) && (!next?.loop || next.id !== this.specs[i]?.id)) this.pads.stop(i);
        }
        this.specs = m.pads;
        break;
      }
      case 'pattern':
        if (!m.pattern) { this.dueIn.fill(-1); this.pads.stopAll(true); }
        this.pattern = m.pattern;
        break;
      case 'note':
        if (m.on) this.synth.noteOn(m.note, m.velocity ?? 0.8, m.gate === undefined ? -1 : Math.round(m.gate * this.sampleRate));
        else this.synth.noteOff(m.note);
        break;
      case 'pad':
        // Zweites Antippen beendet einen laufenden Loop.
        if (!m.on || this.pads.isLooping(m.slot)) this.pads.stop(m.slot);
        else this.startPad(m.slot, m.velocity ?? 0.9, m.semis ?? 0, false);
        break;
      default:
        this.dueIn.fill(-1);
        this.synth.stopAll();
        this.pads.stopAll();
        if (m.kill) this.fx.reset();
    }
  }

  private applyPatch(): void {
    this.synth.setPatch(this.patch, this.fm, this.patch.layers.map((l) => this.samples.get(l.sample.url) ?? null));
  }

  private startPad(slot: number, velocity: number, semis: number, bySequencer: boolean): void {
    const spec = this.specs[slot];
    const sample = spec ? this.samples.get(spec.id) : undefined;
    if (spec && sample) this.pads.start(slot, spec, sample, velocity, semis, bySequencer);
  }

  /** Ein Schritt des Transports ab `offset` Samples im kommenden Block. `abs` zählt seit Eins des Songs. */
  step(abs: number, offset: number, stepSamples: number): void {
    const p = this.pattern;
    if (!p) return;
    this.gateSamples = Math.max(64, Math.round(p.gate * stepSamples));
    if (p.notes.length > 0 && p.notes[abs % p.notes.length] > 0) this.enqueue(offset, -1, abs % p.notes.length);
    for (let t = 0; t < p.tracks.length; t++) {
      const track = p.tracks[t];
      const at = abs % track.velocity.length;
      if (!(track.velocity[at] > 0)) continue;
      const late = abs & 1 ? (track.swing ?? 0) * 0.5 * stepSamples : 0;
      this.enqueue(offset + Math.round(late), t, at);
    }
  }

  private gateSamples = 0;
  private enqueue(dueIn: number, track: number, step: number): void {
    for (let i = 0; i < QUEUE; i++) {
      if (this.dueIn[i] >= 0) continue;
      this.dueIn[i] = dueIn; this.dueTrack[i] = track; this.dueStep[i] = step;
      return;
    }
  }

  private fire(i: number): void {
    this.dueIn[i] = -1;
    const p = this.pattern;
    if (!p) return;
    const step = this.dueStep[i];
    if (this.dueTrack[i] < 0) {
      this.synth.noteOn(p.notes[step] ?? 0, 0.85, this.gateSamples);
      return;
    }
    const track = p.tracks[this.dueTrack[i]];
    if (!track) return;
    if (track.note) this.synth.noteOn(track.note, track.velocity[step] ?? 0, this.gateSamples);
    else this.startPad(track.slot, track.velocity[step] ?? 0, track.semis?.[step] ?? 0, true);
  }

  /** Rechnet `length` Samples nach `left/right`. `false` = still (Kanal bleibt frei). */
  render(length: number): boolean {
    let queued = false;
    for (let i = 0; i < QUEUE; i++) if (this.dueIn[i] >= 0) { queued = true; break; }
    const synthOn = this.synth.activeVoices > 0 || this.synthTail > 0;
    if (!queued && !synthOn && this.pads.active === 0) return false;
    const { left, right, synthL, synthR } = this;
    for (let i = 0; i < length; i++) { left[i] = 0; right[i] = 0; synthL[i] = 0; synthR[i] = 0; }
    let at = 0;
    while (at < length) {
      let next = length;
      for (let i = 0; i < QUEUE; i++) {
        const due = this.dueIn[i];
        if (due < 0) continue;
        if (due <= at) this.fire(i); else if (due < next) next = due;
      }
      this.synth.render(synthL, synthR, at, next);
      this.pads.render(left, right, at, next);
      at = next;
    }
    for (let i = 0; i < QUEUE; i++) if (this.dueIn[i] >= 0) this.dueIn[i] -= length;
    if (this.synth.activeVoices > 0 || synthOn) {
      for (let start = 0; start < length; start += CONTROL_BLOCK) this.fx.process(synthL, synthR, start, Math.min(CONTROL_BLOCK, length - start));
      let peak = 0;
      for (let i = 0; i < length; i++) {
        const l = synthL[i], r = synthR[i];
        peak = Math.max(peak, Math.abs(l), Math.abs(r));
        left[i] += l; right[i] += r;
      }
      // Hall und Echo klingen aus; das Echo kann bis zu 1 s schweigen.
      if (this.synth.activeVoices > 0 || peak > SILENCE) this.synthTail = Math.ceil(1.2 * this.sampleRate);
      else this.synthTail -= length;
    }
    for (let i = 0; i < length; i++) {
      left[i] = guard(left[i]);
      right[i] = guard(right[i]);
    }
    return true;
  }
}

/** Unter 0,9 unverändert, darüber weich begrenzt; kein NaN verlässt die Quelle. */
function guard(x: number): number {
  const a = Math.abs(x);
  if (a <= 0.9) return x;
  if (!(a < 1e6)) return 0;
  const y = 0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1);
  return x < 0 ? -y : y;
}
