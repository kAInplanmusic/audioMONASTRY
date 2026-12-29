/**
 * syntisamplerMONK · Session-Stand lesen, ändern, an den Klangerzeuger geben
 * ==========================================================================
 * Eine Stelle für Oberfläche, Befehle und Ton: der Plugin-Stand der Session.
 * Schreiben darf nur der Halter bzw. die gültige Delegation – das prüft der
 * Speicher; ein abgewiesener Schreibversuch ändert auch den Ton nicht.
 */
import { buildSyntiState, mpcNote, mpcPresetSteps, normalizeMpc, normalizeSampler, normalizeSynth, samplerSlot, type MpcPreset, type MpcSection, type SamplerSection, type SynthSection } from '../core/instrument/synti/settings';
import { parseDx7Sysex } from '../core/instrument/dx7Sysex';
import { sanitizePatch } from '../core/instrument/synti/patch';
import { MPC_SLOT } from '../core/instrument/synti/syntiBank';
import type { SamplerBank } from '../core/sampler/samplerPads';
import { readPluginTransport } from '../core/session/pluginTransport';
import { audioEngine } from './audioEngine';
import { isPluginSettingsHolder, readPluginSettings, writePluginSettings } from './pluginSettings';
import { random } from './random';
import { bankFromPatches } from './syntiFmBank';

const PLUGIN = 'syntisampler';
/** Früherer, nur lokaler Speicher des MPC: einmaliger Startwert. */
const MPC_LEGACY_KEY = 'mcp-state-v2';

export interface SyntiSections { synth: SynthSection; sampler: SamplerSection; mpc: MpcSection }
export type SyntiSectionId = keyof SyntiSections;

export const normalizeSyntiSection: { [K in SyntiSectionId]: (raw: unknown) => SyntiSections[K] } = {
  synth: normalizeSynth, sampler: normalizeSampler, mpc: normalizeMpc,
};

export function readSyntiSection<K extends SyntiSectionId>(id: K): SyntiSections[K] {
  return normalizeSyntiSection[id](readPluginSettings(PLUGIN, { section: id, ...(id === 'mpc' ? { legacyKey: MPC_LEGACY_KEY } : {}) }));
}

export function writeSyntiSection<K extends SyntiSectionId>(id: K, value: SyntiSections[K]): void {
  writePluginSettings(PLUGIN, value, { section: id });
}

/** DX7-Datei laden: Bank in den Stand, erster Klang auf die erste DX7-Schicht (sonst neuer DX7-Klang). Liefert die Meldung. */
export function loadDx7Bank(fileName: string, bytes: Uint8Array): string {
  if (!isPluginSettingsHolder(PLUGIN)) throw new Error('Erst syntisamplerMONK übernehmen – nur der Halter lädt Klänge.');
  const patches = parseDx7Sysex(bytes), synth = readSyntiSection('synth'), first = patches[0];
  const at = synth.patch.layers.findIndex((l) => l.source === 'fm');
  const patch = at >= 0
    ? { ...synth.patch, layers: synth.patch.layers.map((l, i) => (i === at ? { ...l, fmPatch: first } : l)) }
    : sanitizePatch({ name: first.name.trim() || 'DX7', layers: [{ source: 'fm', fmPatch: first, filter: 0, level: 0.9 }] });
  writeSyntiSection('synth', { ...synth, bank: bankFromPatches(fileName, patches), patch });
  return `${patches.length} ${patches.length === 1 ? 'Klang' : 'Klänge'} geladen.`;
}

/** Stand der Session → Klang, Pads und Muster im Worklet. */
export function applySyntiSettings(settings: unknown = readPluginSettings(PLUGIN)): void {
  audioEngine.synti.apply(buildSyntiState(settings), readPluginTransport(PLUGIN).playing);
}

/**
 * Aufnahmen spielen sofort aus dem Speicher (`blob:`). Sobald die Bibliothek sie
 * auf dem Server hat, zeigt das Pad auf die Server-Adresse – sonst bekäme der
 * nächste Halter ein stummes Pad.
 */
export function adoptUploadedSamples(samples: readonly { id: string; url?: string }[]): void {
  const stored = new Map<string, string>();
  for (const s of samples) if (s.url && !s.url.startsWith('blob:')) stored.set(s.id, s.url);
  const moved = (url: string | undefined, id: string | undefined): string | null => (url?.startsWith('blob:') && id ? stored.get(id) ?? null : null);
  const swap = <T extends { url?: string }>(item: T, id: string | undefined): T => {
    const url = moved(item.url, id);
    if (!url) return item;
    audioEngine.synti.rename(item.url as string, url);
    return { ...item, url };
  };
  const sampler = readSyntiSection('sampler'), mpc = readSyntiSection('mpc');
  const pads = { A: sampler.pads.A.map((p) => swap(p, p.sampleId)), B: sampler.pads.B.map((p) => swap(p, p.sampleId)) };
  if ([...pads.A, ...pads.B].some((p, i) => p !== [...sampler.pads.A, ...sampler.pads.B][i])) writeSyntiSection('sampler', { ...sampler, pads });
  const entries = Object.entries(mpc.padSamples).map(([k, s]) => [k, swap(s, s.id)] as const);
  if (entries.some(([k, s]) => s !== mpc.padSamples[Number(k)])) writeSyntiSection('mpc', { ...mpc, padSamples: Object.fromEntries(entries) });
}

let selectedMpcPad = 0;
export const mpcSelection = (): number => selectedMpcPad;
export function selectMpcPad(pad: number): void { selectedMpcPad = Math.max(0, Math.min(15, Math.trunc(pad))); }

/** `pattern_four`/`pattern_break`/`pattern_random`: Muster des gewählten MPC-Pads. */
export function applyMpcPreset(preset: MpcPreset): void {
  const mpc = readSyntiSection('mpc');
  writeSyntiSection('mpc', { ...mpc, patterns: { ...mpc.patterns, [`${mpc.bank}:${selectedMpcPad}`]: mpcPresetSteps(preset, mpc.seqCount, random) } });
}

export function playSamplerPad(bank: SamplerBank, pad: number, velocity = 0.9, semis = 0): void {
  void audioEngine.synti.pad(samplerSlot(bank, pad), velocity, semis);
}

/** Leere MPC-Pads spielen den Synth. */
export function playMpcPad(pad: number, velocity: number): void {
  if (readSyntiSection('mpc').padSamples[pad]) void audioEngine.synti.pad(MPC_SLOT + pad, velocity);
  else void audioEngine.synti.noteOn(mpcNote(pad), velocity, 0.3);
}

/** Pad 1 liegt auf Note 36 (C1/C2, Vorgabe üblicher Pad-Controller). */
const PAD_BASE_NOTE = 36;

/** Note eines angeschlossenen Controllers im offenen Bereich spielen: Tasten = Synth, sonst Pads 1–16. */
export function playExternalNote(section: SyntiSectionId, note: number, velocity: number): void {
  if (section === 'synth') {
    if (velocity > 0) void audioEngine.synti.noteOn(note, velocity); else audioEngine.synti.noteOff(note);
    return;
  }
  const pad = note - PAD_BASE_NOTE;
  if (velocity <= 0 || pad < 0 || pad > 15) return;
  if (section === 'sampler') playSamplerPad(readSyntiSection('sampler').bank, pad, velocity);
  else playMpcPad(pad, velocity);
}
