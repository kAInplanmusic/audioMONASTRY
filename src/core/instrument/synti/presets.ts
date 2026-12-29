/**
 * syntisamplerMONK · eigene Klänge des Schicht-Synths
 * ==================================================
 * Selbst gebaut, eigene Namen. Jeder Eintrag nennt nur, was vom Grundklang
 * abweicht (`sanitizePatch` ergänzt den Rest).
 */
import { DX7_PRESETS } from '../dx7Presets';
import { MOD_SOURCES, MOD_TARGETS, sanitizePatch, type SyntiLayer, type SyntiPatch } from './patch';

export type PresetGroup = 'Bass' | 'Lead' | 'Pad' | 'Pluck' | 'Keys' | 'FX' | 'DX7' | 'Granular';
type LayerSpec = Partial<SyntiLayer>;
type PatchSpec = Partial<Omit<SyntiPatch, 'layers' | 'routes'>> & { layers: LayerSpec[]; routes?: [source: string, target: string, depth: number][] };

const texture = (id: string, name: string) => ({ url: `intern:${id}`, name: `Textur ${name}` });
const make = (group: PresetGroup, name: string, spec: PatchSpec): { group: PresetGroup; patch: SyntiPatch } => ({
  group,
  patch: sanitizePatch({
    ...spec, name,
    routes: spec.routes?.map(([source, target, depth]) =>
      ({ source: (MOD_SOURCES as readonly string[]).indexOf(source), target: (MOD_TARGETS as readonly string[]).indexOf(target), depth })),
  }),
});

export const SYNTI_PRESETS: readonly { group: PresetGroup; patch: SyntiPatch }[] = [
  make('Bass', 'Kellergewölbe', { mono: true, glide: 0.05, drive: 0.25, layers: [
    { shape: 2, octave: -2, sub: 0.6, filter: 2, cutoff: 260, reso: 0.35, envAmt: 0.45, fD: 0.22, fS: 0.1, aS: 0.85, aR: 0.12, level: 0.9 },
    { shape: 3, pw: 0.32, octave: -1, filter: 2, cutoff: 420, reso: 0.25, envAmt: 0.3, fD: 0.16, fS: 0, aD: 0.25, aS: 0.3, aR: 0.1, level: 0.4 },
  ] }),
  make('Bass', 'Steinfuß', { mono: true, layers: [
    { source: 'fm', fm: 4, level: 0.9 }, { shape: 0, octave: -2, aD: 0.6, aS: 0.7, aR: 0.12, level: 0.7 },
  ] }),
  make('Bass', 'Sägewerk', { mono: true, glide: 0.03, drive: 0.4, layers: [
    { shape: 2, octave: -2, unison: 5, detune: 0.35, spread: 0.5, filter: 2, cutoff: 700, reso: 0.3, envAmt: 0.25, fD: 0.3, fS: 0.2, aR: 0.12 },
    { shape: 0, octave: -2, aR: 0.12, level: 0.6 },
  ], routes: [['LFO 2', 'Cutoff', 0.12]] }),
  make('Lead', 'Turmfanfare', { mono: true, glide: 0.06, delay: 0.22, reverb: 0.15, layers: [
    { shape: 2, unison: 7, detune: 0.42, spread: 0.8, filter: 1, cutoff: 5200, reso: 0.2, envAmt: 0.15, aA: 0.01, aR: 0.25 },
    { shape: 3, pw: 0.4, octave: 1, filter: 1, cutoff: 6000, level: 0.3 },
  ], routes: [['LFO 1', 'Tonhöhe', 0.008]], lfo1Rate: 5.3 }),
  make('Lead', 'Nadelöhr', { mono: true, glide: 0.08, drive: 0.35, delay: 0.25, layers: [
    { source: 'wave', wave: 5, morph: 0.45, filter: 1, cutoff: 7000, reso: 0.35, aR: 0.2 },
  ], routes: [['LFO 2', 'Morph/PW', 0.3], ['LFO 1', 'Tonhöhe', 0.008]], lfo1Rate: 5.6, lfo2Rate: 0.7 }),
  make('Lead', 'Rohrblatt', { mono: true, glide: 0.04, reverb: 0.2, layers: [
    { source: 'wave', wave: 1, morph: 0.6, filter: 1, cutoff: 3600, reso: 0.25, envAmt: 0.2, fA: 0.06, aA: 0.04, noise: 0.05, aR: 0.18 },
  ], routes: [['LFO 1', 'Tonhöhe', 0.01], ['Anschlag', 'Cutoff', 0.25]], lfo1Rate: 5 }),
  make('Pad', 'Morgennebel', { width: 1.4, chorus: 0.5, reverb: 0.5, reverbSize: 0.75, layers: [
    { shape: 2, unison: 5, detune: 0.4, spread: 1, filter: 2, cutoff: 1100, reso: 0.1, aA: 0.9, aD: 2, aS: 0.85, aR: 2.2, level: 0.6 },
    { source: 'wave', wave: 1, morph: 0.3, octave: 1, unison: 3, detune: 0.3, spread: 0.9, filter: 1, cutoff: 3000, aA: 1.4, aR: 2.5, level: 0.4 },
    { source: 'grain', sample: texture('chor', 'Chor'), gPos: 0.3, gSize: 160, gDensity: 22, gSpray: 0.5, spread: 0.9, filter: 1, cutoff: 5000, aA: 1.2, aR: 2.5, level: 0.45 },
  ], routes: [['LFO 2', 'Cutoff', 0.12], ['LFO 1', 'Morph/PW', 0.25]], lfo1Rate: 0.13, lfo2Rate: 0.21 }),
  make('Pad', 'Kreuzgang', { width: 1.3, reverb: 0.6, reverbSize: 0.85, layers: [
    { source: 'wave', wave: 4, morph: 0.4, unison: 3, detune: 0.25, spread: 0.9, filter: 1, cutoff: 2400, aA: 0.6, aR: 1.8, level: 0.6 },
    { source: 'fm', fm: 3, level: 0.5 },
  ], routes: [['LFO 2', 'Morph/PW', 0.3]], lfo2Rate: 0.16 }),
  make('Pad', 'Eisblume', { width: 1.5, chorus: 0.35, reverb: 0.55, reverbSize: 0.8, layers: [
    { source: 'wave', wave: 2, morph: 0.5, octave: 1, filter: 1, cutoff: 6000, aA: 1.1, aR: 2.4, level: 0.4 },
    { shape: 1, unison: 3, detune: 0.3, spread: 1, filter: 0, aA: 0.7, aR: 2, level: 0.7 },
    { source: 'grain', sample: texture('glas', 'Glas'), gPos: 0.1, gSize: 120, gDensity: 18, gSpray: 0.6, spread: 1, filter: 0, aA: 1, aR: 2.4, level: 0.4 },
  ], routes: [['LFO 2', 'Morph/PW', 0.35]], lfo2Rate: 0.11 }),
  make('Pluck', 'Tropfstein', { delay: 0.3, delayTime: 0.25, reverb: 0.3, layers: [
    { shape: 3, pw: 0.45, filter: 2, cutoff: 500, reso: 0.3, envAmt: 0.6, fD: 0.18, fS: 0, aD: 0.5, aS: 0, aR: 0.35 },
    { source: 'wave', wave: 2, morph: 0.3, octave: 1, filter: 0, aD: 0.25, aS: 0, aR: 0.25, level: 0.3 },
  ], routes: [['Anschlag', 'Cutoff', 0.2]] }),
  make('Pluck', 'Zitterdraht', { delay: 0.2, reverb: 0.25, layers: [
    { source: 'fm', fm: 7, level: 0.8 }, { shape: 2, filter: 2, cutoff: 900, envAmt: 0.4, fD: 0.12, fS: 0, aD: 0.35, aS: 0, aR: 0.3, level: 0.45 },
  ] }),
  make('Pluck', 'Kieselstein', { reverb: 0.2, layers: [
    { shape: 1, filter: 0, aD: 0.22, aS: 0, aR: 0.2 }, { source: 'wave', wave: 3, morph: 0.5, filter: 4, cutoff: 1800, reso: 0.4, aD: 0.1, aS: 0, aR: 0.1, level: 0.5 },
  ] }),
  make('Keys', 'Samtklavier', { chorus: 0.35, reverb: 0.2, layers: [
    { source: 'fm', fm: 0, level: 0.85 }, { shape: 1, octave: -1, filter: 1, cutoff: 1400, aD: 1.6, aS: 0.1, aR: 0.4, level: 0.35 },
  ] }),
  make('Keys', 'Kapellenorgel', { reverb: 0.45, reverbSize: 0.7, layers: [
    { source: 'wave', wave: 4, morph: 0.7, filter: 0, aA: 0.01, aS: 1, aR: 0.12, level: 0.7 },
    { source: 'wave', wave: 4, morph: 0.2, octave: 1, fine: 4, filter: 0, aA: 0.01, aS: 1, aR: 0.12, level: 0.3 },
  ], routes: [['LFO 1', 'Pegel', 0.08]], lfo1Rate: 6.2 }),
  make('Keys', 'Blaue Tasten', { drive: 0.15, chorus: 0.25, layers: [
    { shape: 3, pw: 0.5, filter: 2, cutoff: 1500, reso: 0.15, envAmt: 0.3, fD: 0.5, fS: 0.2, aD: 1.2, aS: 0.35, aR: 0.3 },
    { source: 'wave', wave: 2, morph: 0.2, filter: 0, aD: 0.4, aS: 0, aR: 0.3, level: 0.35 },
  ], routes: [['Anschlag', 'Cutoff', 0.3]] }),
  make('FX', 'Sternenfall', { delay: 0.5, delayFb: 0.6, reverb: 0.6, reverbSize: 0.9, width: 1.6, layers: [
    { source: 'wave', wave: 2, morph: 0.8, octave: 1, filter: 5, cutoff: 2500, aD: 1.8, aS: 0, aR: 1.5 },
  ], routes: [['Mod-Hülle', 'Tonhöhe', 0.5], ['LFO 1', 'Panorama', 0.8]], modA: 0.001, modD: 1.6, lfo1Rate: 7 }),
  make('FX', 'Sturmfront', { gain: 1.5, reverb: 0.4, reverbSize: 0.8, layers: [
    { shape: 0, level: 1, noise: 1, filter: 4, cutoff: 900, reso: 0.45, aA: 1.5, aS: 1, aR: 2 },
  ], routes: [['LFO 2', 'Cutoff', 0.35]], lfo2Rate: 0.25 }),
  make('FX', 'Störsender', { drive: 0.6, delay: 0.3, delayTime: 0.12, layers: [
    { source: 'fm', fm: 11, level: 0.8 }, { source: 'wave', wave: 3, morph: 1, filter: 4, cutoff: 2000, reso: 0.6, aS: 1, level: 0.5 },
  ], routes: [['LFO 1', 'Cutoff', 0.7], ['LFO 1', 'Tonhöhe', 0.4]], lfo1Shape: 4, lfo1Rate: 9 }),
  ...DX7_PRESETS.map((p, fm) => make('DX7', p.name, { layers: [{ source: 'fm', fm, filter: 0, level: 0.9 }] })),
  make('Granular', 'Stehender Chor', { gain: 1.4, reverb: 0.35, layers: [
    { source: 'grain', sample: texture('chor', 'Chor'), gPos: 0.35, gSize: 130, gDensity: 30, gSpray: 0.2, freeze: true, filter: 0, aA: 0.15, aR: 0.8 },
  ] }),
  make('Granular', 'Glasregen', { gain: 1.4, reverb: 0.45, delay: 0.25, layers: [
    { source: 'grain', sample: texture('glas', 'Glas'), gPos: 0.02, gSize: 60, gDensity: 14, gSpray: 0.8, spread: 1, filter: 0, aA: 0.02, aR: 1.2 },
  ], routes: [['Zufall', 'Korn-Position', 0.2]] }),
  make('Granular', 'Atemzug', { gain: 1.4, reverb: 0.3, layers: [
    { source: 'grain', sample: texture('luft', 'Luft'), gPos: 0.1, gSize: 220, gDensity: 18, gSpray: 0.4, spread: 1, filter: 1, cutoff: 4000, aA: 0.6, aR: 1.4 },
  ] }),
  make('Granular', 'Splittersaite', { gain: 1.4, delay: 0.2, layers: [
    { source: 'grain', sample: texture('saite', 'Saite'), gPos: 0, gSize: 40, gDensity: 45, gSpray: 0.1, filter: 1, cutoff: 6000, aA: 0.003, aD: 1.2, aS: 0.2, aR: 0.4 },
  ] }),
];

export const PRESET_GROUPS: readonly PresetGroup[] = ['Bass', 'Lead', 'Pad', 'Pluck', 'Keys', 'FX', 'DX7', 'Granular'];
