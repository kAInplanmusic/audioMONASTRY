import { describe, expect, it } from 'vitest';
import { buildSyntiState, mpcPresetSteps, normalizeMpc, normalizeSampler, normalizeSynth, syntiSampleUrls } from '../src/core/instrument/synti/settings';
import { sanitizePatch, visiblePatchKeys } from '../src/core/instrument/synti/patch';
import { SYNTI_PRESETS } from '../src/core/instrument/synti/presets';
import { bankFromPatches, bankPatches } from '../src/utils/syntiFmBank';
import { DX7_PRESETS } from '../src/core/instrument/dx7Presets';
import { emptyPadsByBank } from '../src/core/sampler/samplerPads';
import { MAX_PLUGIN_SETTINGS_CHARS } from '../src/core/session/authoritativeSession';

const on = (...steps: number[]) => Array.from({ length: 16 }, (_, i) => steps.includes(i));

describe('syntisamplerMONK · Session-Stand', () => {
  it('leerer oder kaputter Stand ergibt einen spielbaren Klang ohne Muster', () => {
    for (const raw of [null, undefined, 'x', { synth: 5, sampler: [], mpc: { padSamples: 7, patterns: 'x' } }]) {
      const s = buildSyntiState(raw);
      expect(s.patch).toEqual(SYNTI_PRESETS[0].patch);
      expect(s.pads.every((p) => p === null)).toBe(true);
      expect(s.pattern.tracks).toEqual([]);
    }
  });

  it('alte Notenmuster in Hertz werden zu Noten', () => {
    expect(normalizeSynth({ seq: [440, 0, 261.63] }).notes.slice(0, 4)).toEqual([69, 0, 60, 0]);
  });

  it('die Muster aller Pads beider Bänke und der MPC laufen zusammen, nicht nur die des gewählten', () => {
    const pads = emptyPadsByBank();
    pads.A[0].url = '/a'; pads.A[5].url = '/b'; pads.B[2].url = '/c';
    const s = buildSyntiState({
      sampler: { pads, seqs: { 'A:0': on(0), 'A:5': on(4), 'B:2': on(8), 'A:9': on(1) }, stepPitches: { 'A:5': { 4: 7 } }, bank: 'A' },
      mpc: { bank: 'C', swing: 0.5, patterns: { 'C:3': on(2), 'A:3': on(3) }, padSamples: { 3: { url: '/d', name: 'D' } } },
    });
    // Pad A:9 hat keinen Klang; Bank A der MPC ist nicht gewählt.
    expect(s.pattern.tracks.map((t) => t.slot)).toEqual([0, 5, 18, 35]);
    expect(s.pattern.tracks[1].semis?.[4]).toBe(7);
    expect(s.pattern.tracks.map((t) => t.swing ?? 0)).toEqual([0, 0, 0, 0.5]);
    expect([...syntiSampleUrls({ ...s, patch: sanitizePatch({}) })].sort()).toEqual(['/a', '/b', '/c', '/d']);
    expect(buildSyntiState({ sampler: { pads, seqs: { 'A:0': on(0) }, quantize: false } }).pattern.tracks).toEqual([]);
  });

  it('MPC-Vorlagen und Grenzen', () => {
    expect(mpcPresetSteps('four', 16, () => 0)).toEqual(on(0, 4, 8, 12));
    expect(mpcPresetSteps('random', 32, () => 0)).toHaveLength(32);
    expect(normalizeMpc({ padSamples: { 99: { url: '/x' }, 1: { name: 'ohne url' } } }).padSamples).toEqual({});
    expect(normalizeSampler({ seqCount: 7, bank: 'Z' })).toMatchObject({ seqCount: 16, bank: 'A' });
  });

  it('eine DX7-Bank mit 32 Klängen übersteht den Stand und passt samt vollem Plugin in die Grenze', () => {
    const voices = Array.from({ length: 32 }, (_, i) => DX7_PRESETS[i % DX7_PRESETS.length]);
    const bank = bankFromPatches('Meine Bank.syx', voices);
    expect(bank.name).toBe('Meine Bank');
    expect(bankPatches(bank).map((p) => p.algorithm)).toEqual(voices.map((p) => p.algorithm));
    expect(bankPatches({ name: 'x', data: '%%%' })).toEqual([]);
    const url = `/api/library/${'x'.repeat(230)}`;
    const pads = emptyPadsByBank();
    for (const b of ['A', 'B'] as const) pads[b].forEach((p, i) => Object.assign(p, { url, sampleId: `capture-${i}`, name: 'N'.repeat(40), bpm: 128, key: 'Am', seconds: 60 }));
    const seqs = Object.fromEntries(['A', 'B'].flatMap((b) => pads.A.map((_, i) => [`${b}:${i}`, Array(32).fill(false)])));
    const full = {
      synth: { patch: sanitizePatch({ layers: Array(4).fill({ source: 'fm', fmPatch: DX7_PRESETS[0] }) }), notes: Array(16).fill(100), gate: 0.8, bank },
      sampler: { pads, seqs, stepPitches: {}, quantize: true, seqCount: 32, bank: 'A' },
      mpc: { bank: 'A', seqCount: 32, swing: 0.5, patterns: Object.fromEntries(['A', 'B', 'C', 'D'].flatMap((b) => pads.A.map((_, i) => [`${b}:${i}`, Array(32).fill(false)]))), padSamples: Object.fromEntries(pads.A.map((_, i) => [i, { url, name: 'N'.repeat(40) }])) },
    };
    expect(JSON.stringify(full).length).toBeLessThan(MAX_PLUGIN_SETTINGS_CHARS);
  });

  it('Effekt- und LFO-Regler erscheinen nur, wenn sie wirken', () => {
    const quiet = visiblePatchKeys(sanitizePatch({ delay: 0, reverb: 0, routes: [] }));
    for (const k of ['delayTime', 'delayFb', 'reverbSize', 'lfo1Rate', 'lfo2Rate', 'modA']) expect(quiet).not.toContain(k);
    const busy = visiblePatchKeys(sanitizePatch({ delay: 0.3, reverb: 0.3, routes: [{ source: 1, target: 1, depth: 0.5 }, { source: 3, target: 0, depth: 0.2 }] }));
    for (const k of ['delayTime', 'reverbSize', 'lfo1Rate', 'modA']) expect(busy).toContain(k);
    expect(busy).not.toContain('lfo2Rate');
  });
});
