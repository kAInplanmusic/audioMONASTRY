/**
 * audioMONASTRY · Instrument-Note-Bridge (AUDIO-P1-002 · aus `audioEngine` ausgelagert)
 * ==================================================================================
 * Kapselt die instrumentMONK-Noten-Steuerung an den V2-Sink und den
 * it-synth-Worklet (Note-On/Off, All-Notes-Off, Automation) sowie die reine
 * Abbildung einer Instrument-Definition auf ein Worklet-`PitchDef`.
 *
 * Ohne Engine-Zustand: Sink und Worklet-Node werden hereingereicht.
 */
import { INSTRUMENT_PATCHES } from '../data/instrumentSynths';
import type { InstrumentDefinition } from '../core/instrument/types';
import type { TrackType } from '../types';
import { SOURCE_CHANNEL } from '../plugins/sourceChannels';
import type { V2LiveSink } from '../core/audio/backends/V2LiveSink';
import type { InstrumentPitchDef } from '../core/instrument/itSynthVoice';

export interface InstrumentNoteBridgeDeps {
  getSink(): V2LiveSink;
}

/** Wandelt eine instrumentMONK-Definition in ein worklet-taugliches PitchDef um (rein). */
export function toPitchDef(def: InstrumentDefinition): InstrumentPitchDef {
  const a = def as unknown as Record<string, unknown>;
  const common: Record<string, unknown> = {
    id: def.id, name: def.name, kind: def.kind,
    attack: a.attack ?? 0.01,
    release: a.release ?? 0.3,
    cutoff: a.cutoff ?? a.filterFreq,
    resonance: a.resonance ?? a.filterQ,
    osc: a.osc ?? a.wave,
  };
  if (def.kind === 'acoustic') {
    // Additive Patches (instrumentSynths): Hülle [A,D,S,R], Filter, Vibrato,
    // Anblasrauschen – Klangmodell der früheren NativeAudioKit-Kette, jetzt im
    // V2-Worklet (itSynth) gerendert.
    const env = Array.isArray(a.env) ? (a.env as unknown[]) : [];
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    common.partials = a.partials;
    common.attack = num(a.attack) ?? num(env[0]) ?? 0.01;
    common.decay = num(env[1]);
    common.sustain = num(env[2]);
    common.release = num(a.release) ?? num(env[3]) ?? 0.3;
    common.filterMode = a.filterType;
    common.vibratoHz = num(a.vibratoHz) ?? 0;
    common.vibratoCents = (num(a.vibratoAmt) ?? 0) * 80;
    common.breath = Math.max(0, Math.min(1, num(a.noise) ?? 0));
  }
  if (def.kind === 'fm') { common.modulatorOsc = a.modulator; common.modIndex = a.modIndex; common.ratio = 2; }
  if (def.kind === 'drum') { common.freqStart = a.freqStart; common.freqEnd = a.freqEnd; common.noise = a.noise; common.noiseFilter = a.filterFreq; common.multiBurst = a.multiBurst; common.click = a.click; common.decay = a.decay; }
  if (def.kind === 'fx') { common.lfoRate = a.lfoRate; common.freq = a.freq; common.freqStartHZ = a.freqStart; common.freqEndHZ = a.freqEnd; common.resonance = a.resonance; common.noiseType = a.noiseType; common.wobble = 0.15; }
  return common as unknown as InstrumentPitchDef;
}

/** Instrument-Patch-Katalog (unverändert durchgereicht). */
export function instrumentPatches() {
  return INSTRUMENT_PATCHES;
}

export class InstrumentNoteBridge {
  constructor(private readonly deps: InstrumentNoteBridgeDeps) {}

  /** Steuert den Synth (Note-On) – Phase 9: hörbar über den V2-Sink. */
  noteOn(freq: number, velocity = 1, track: TrackType = SOURCE_CHANNEL.syntisampler): void {
    this.deps.getSink().setSynthSource(track, Math.max(20, Math.min(20000, freq)), 'lead');
    this.deps.getSink().synthTrigger(track, Math.max(0.2, Math.min(1, velocity)));
  }

  noteOff(track: TrackType = SOURCE_CHANNEL.syntisampler): void {
    this.deps.getSink().stopSample(track);
  }

  /** Harte Note-Aus (alle Stimmen) – für Umschalten/Stop. */
  allNotesOff(): void {
    this.deps.getSink().itAllNotesOff();
  }

  /** Sendet eine sample-genaue Automations-Rampe an den instrumentMONK-Worklet. */
  automate(
    param: 'cutoff' | 'resonance' | 'modIndex' | 'gain' | 'lfoRate' | 'lfoDepth',
    value: number,
    rampTime = 0.02,
  ): void {
    this.deps.getSink().itAutomate(param, value, rampTime);
  }
}
