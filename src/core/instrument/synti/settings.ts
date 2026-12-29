/**
 * syntisamplerMONK · vom Session-Stand zum Klang
 * ==============================================
 * Der Stand des Plugins hat drei Bereiche: `synth` (Klang und Noten), `sampler`
 * (32 Pads in zwei Bänken samt Mustern) und `mpc` (16 Pads, 4 Musterbänke).
 * Hier wird daraus, was der Klangerzeuger braucht. Reine Funktionen: Oberfläche,
 * Brücke zur Engine und Tests lesen denselben Stand.
 */
import { padsFromSettings, SAMPLER_BANKS, type PadsByBank, type SamplerBank, type SamplerPad } from '../../sampler/samplerPads';
import type { PadSpec } from './padVoices';
import { sanitizePatch, sanitizeSampleRef, type SyntiPatch } from './patch';
import { SYNTI_PRESETS } from './presets';
import { MPC_SLOT, PAD_SLOTS, type PadTrack, type SyntiPattern } from './syntiBank';

export const NOTE_STEPS = 16;
/** Leere MPC-Pads spielen den Synth chromatisch ab C3. */
const MPC_BASE_NOTE = 48;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown, min: number, max: number, def: number): number =>
  (typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def);

// --- synth ------------------------------------------------------------------

/** Geladene DX7-Bank (SysEx, base64) – gehört zum Stand, damit der nächste Halter sie hat. */
export interface SyntiFmBank { name: string; data: string }
export interface SynthSection {
  patch: SyntiPatch;
  /** 16 Schritte, MIDI-Note oder 0 = Pause. */
  notes: number[];
  /** Notenlänge in Schritten. */
  gate: number;
  bank: SyntiFmBank | null;
}

const hzToMidi = (hz: number): number => Math.round(69 + 12 * Math.log2(hz / 440));

export function normalizeSynth(raw: unknown): SynthSection {
  const r = isRecord(raw) ? raw : {};
  // Alter Stand: `seq` mit Frequenzen in Hz.
  const legacy = Array.isArray(r.seq) ? r.seq.map((f) => (typeof f === 'number' && f > 0 ? hzToMidi(f) : 0)) : [];
  const list = Array.isArray(r.notes) ? r.notes : legacy;
  const bank = isRecord(r.bank) && typeof r.bank.data === 'string' ? { name: String(r.bank.name ?? 'Bank').slice(0, 40), data: r.bank.data } : null;
  return {
    patch: isRecord(r.patch) ? sanitizePatch(r.patch) : SYNTI_PRESETS[0].patch,
    notes: Array.from({ length: NOTE_STEPS }, (_, i) => Math.round(finite(list[i], 0, 127, 0))),
    gate: finite(r.gate, 0.1, 16, 0.8),
    bank,
  };
}

// --- sampler ----------------------------------------------------------------

export interface SamplerSection {
  pads: PadsByBank;
  /** `A:0` → Schritte des Pads. */
  seqs: Record<string, boolean[]>;
  /** `A:0` → Halbtöne je Schritt. */
  stepPitches: Record<string, Record<number, number>>;
  /** Muster der Pads an/aus. */
  quantize: boolean;
  seqCount: 16 | 32;
  bank: SamplerBank;
}

export function normalizeSampler(raw: unknown): SamplerSection {
  const r = isRecord(raw) ? raw : {};
  return {
    pads: padsFromSettings(r.pads),
    seqs: isRecord(r.seqs) ? r.seqs as Record<string, boolean[]> : {},
    stepPitches: isRecord(r.stepPitches) ? r.stepPitches as Record<string, Record<number, number>> : {},
    quantize: r.quantize !== false,
    seqCount: r.seqCount === 32 ? 32 : 16,
    bank: r.bank === 'B' ? 'B' : 'A',
  };
}

// --- mpc --------------------------------------------------------------------

export const MPC_BANKS = ['A', 'B', 'C', 'D'] as const;
export type MpcBank = (typeof MPC_BANKS)[number];
export interface MpcSample { url: string; name: string; id?: string }
export interface MpcSection {
  bank: MpcBank;
  seqCount: 16 | 32;
  swing: number;
  patterns: Record<string, boolean[]>;
  padSamples: Record<number, MpcSample>;
}

export function normalizeMpc(raw: unknown): MpcSection {
  const r = isRecord(raw) ? raw : {};
  const padSamples: Record<number, MpcSample> = {};
  if (isRecord(r.padSamples)) {
    for (const [key, value] of Object.entries(r.padSamples)) {
      const i = Number(key);
      if (!Number.isInteger(i) || i < 0 || i > 15 || !isRecord(value) || typeof value.url !== 'string' || !value.url) continue;
      padSamples[i] = { ...sanitizeSampleRef(value), ...(typeof value.id === 'string' ? { id: value.id } : {}) };
    }
  }
  return {
    bank: MPC_BANKS.includes(r.bank as MpcBank) ? r.bank as MpcBank : 'A',
    seqCount: r.seqCount === 32 ? 32 : 16,
    swing: finite(r.swing, 0, 1, 0),
    patterns: isRecord(r.patterns) ? r.patterns as Record<string, boolean[]> : {},
    padSamples,
  };
}

export type MpcPreset = 'four' | 'break' | 'random';
export function mpcPresetSteps(preset: MpcPreset, count: number, random: () => number): boolean[] {
  return Array.from({ length: count }, (_, i) => (preset === 'four' ? i % 4 === 0 : preset === 'break' ? i % 4 === 0 || i % 7 === 3 : random() < 0.5));
}

export const mpcNote = (pad: number): number => MPC_BASE_NOTE + pad;

// --- Klangerzeuger ----------------------------------------------------------

export const samplerSlot = (bank: SamplerBank, pad: number): number => (bank === 'B' ? 16 : 0) + pad;

const padSpec = (p: SamplerPad): PadSpec | null => (p.url ? {
  id: p.url, start: p.start, end: p.end, loop: p.loop, loopStart: p.loopStart, loopEnd: p.loopEnd,
  crossMs: p.cross, reverse: p.reverse, pitch: p.pitch, level: p.level, pan: p.pan,
} : null);

const plainPad = (url: string): PadSpec =>
  ({ id: url, start: 0, end: 1, loop: false, loopStart: 0, loopEnd: 1, crossMs: 10, reverse: false, pitch: 0, level: 1, pan: 0 });

export interface SyntiState {
  patch: SyntiPatch;
  pads: (PadSpec | null)[];
  pattern: SyntiPattern;
}

/** Der ganze Plugin-Stand als Klang, Pads und Muster. */
export function buildSyntiState(settings: unknown): SyntiState {
  const s = isRecord(settings) ? settings : {};
  const synth = normalizeSynth(s.synth), sampler = normalizeSampler(s.sampler), mpc = normalizeMpc(s.mpc);
  const pads: (PadSpec | null)[] = Array(PAD_SLOTS).fill(null);
  const tracks: PadTrack[] = [];
  for (const bank of SAMPLER_BANKS) {
    sampler.pads[bank].forEach((pad, i) => {
      const slot = samplerSlot(bank, i), key = `${bank}:${i}`, spec = padSpec(pad), steps = sampler.seqs[key];
      pads[slot] = spec;
      if (!spec || !sampler.quantize || !Array.isArray(steps) || !steps.some(Boolean)) return;
      const semis = sampler.stepPitches[key];
      tracks.push({
        slot,
        velocity: Array.from({ length: sampler.seqCount }, (_, k) => (steps[k] ? 0.9 : 0)),
        ...(isRecord(semis) ? { semis: Array.from({ length: sampler.seqCount }, (_, k) => finite((semis as Record<number, number>)[k], -24, 24, 0)) } : {}),
      });
    });
  }
  for (let i = 0; i < 16; i++) {
    const sample = mpc.padSamples[i], steps = mpc.patterns[`${mpc.bank}:${i}`], slot = MPC_SLOT + i;
    if (sample) pads[slot] = plainPad(sample.url);
    if (!Array.isArray(steps) || !steps.some(Boolean)) continue;
    tracks.push({
      slot, swing: mpc.swing,
      velocity: Array.from({ length: mpc.seqCount }, (_, k) => (steps[k] ? (k % 4 === 0 ? 1 : 0.72) : 0)),
      ...(sample ? {} : { note: mpcNote(i) }),
    });
  }
  return { patch: synth.patch, pads, pattern: { notes: synth.notes, gate: synth.gate, tracks } };
}

/** Alle Klänge (URLs), die dieser Stand braucht. */
export function syntiSampleUrls(state: Pick<SyntiState, 'patch' | 'pads'>): Set<string> {
  const urls = new Set<string>();
  for (const pad of state.pads) if (pad) urls.add(pad.id);
  for (const l of state.patch.layers) if (l.source === 'grain' || l.source === 'sample') urls.add(l.sample.url);
  return urls;
}
