import { describe, expect, it } from 'vitest';
import { LAYER_PARAMS, PATCH_PARAMS, MOD_TARGETS, sanitizePatch, visibleLayerKeys, type LayerNumberKey, type LayerSource } from '../src/core/instrument/synti/patch';
import { SYNTI_PRESETS } from '../src/core/instrument/synti/presets';
import { TABLE_HARMONICS, tableLevel } from '../src/core/instrument/synti/tables';
import { amplitudeAt, bankWith, centroid, inharmonicDb, peak, playNote, rms, run, spectrum, SR, type Rendered } from './syntiHelpers';

const open = { filter: 0, aD: 1, aS: 1, vel: 0 };
/** Größte Abweichung zweier Klänge: Pegel je Kanal und Spektrum (dB) in Terzbändern, über drei Zeitfenster. */
function difference(a: Rendered, b: Rendered): number {
  let max = 0;
  for (const ch of ['left', 'right'] as const) {
    for (const from of [0, 8192, 24576]) {
      const x = spectrum(a[ch], from, 8192), y = spectrum(b[ch], from, 8192);
      const top = Math.max(...x, ...y);
      if (top < 1e-9) continue;
      for (let lo = 4; lo < 4000; lo = Math.ceil(lo * 1.26)) {
        let p = 0, q = 0;
        for (let i = lo; i < Math.min(x.length, Math.ceil(lo * 1.26)); i++) { p += x[i]; q += y[i]; }
        // Bänder 60 dB unter der Spitze zählen nicht.
        const floor = top * 1e-6;
        max = Math.max(max, Math.abs(10 * Math.log10((p + floor) / (q + floor))));
      }
    }
  }
  return max;
}

describe('Schicht-Synth', () => {
  it('Tonhöhe stimmt für alle Tonquellen (Oktave, Halbtöne, Feinstimmung)', () => {
    for (const layer of [{ shape: 0 }, { shape: 1 }, { shape: 2 }, { shape: 3 }, { source: 'wave' }, { source: 'fm', fm: 9 }, { source: 'sample', sample: { url: 'intern:saite', name: 's' } }]) {
      const out = playNote({ layers: [{ ...open, ...layer }] }, 0.8, 69).left;
      expect(amplitudeAt(out, 440, SR, 9600), JSON.stringify(layer)).toBeGreaterThan(8 * amplitudeAt(out, 466.2, SR, 9600));
    }
    const up = playNote({ layers: [{ ...open, shape: 0, octave: 1, semi: 3, fine: 0 }] }, 0.6, 69).left;
    expect(amplitudeAt(up, 1046.5, SR, 4800)).toBeGreaterThan(20 * amplitudeAt(up, 880, SR, 4800));
  });

  it('Rückfaltung: Säge, Puls und Wellentabellen bleiben über das ganze Register sauber', () => {
    // Obertongrenze liegt immer unter der halben Abtastrate.
    for (let note = 12; note <= 127; note++) {
      const inc = (440 * 2 ** ((note - 69) / 12)) / SR;
      expect(TABLE_HARMONICS[tableLevel(inc)] * inc).toBeLessThanOrEqual(0.5);
    }
    const worst: Record<string, number> = {};
    for (const [name, layer] of Object.entries({ saw: { shape: 2 }, pulse: { shape: 3, pw: 0.3 }, digital: { source: 'wave', wave: 3, morph: 1 }, sync: { source: 'wave', wave: 5, morph: 0.7 } })) {
      worst[name] = Math.max(...[45, 69, 81, 93, 105].map((note) => {
        const out = playNote({ layers: [{ ...open, ...layer }] }, 0.6, note).left;
        return inharmonicDb(out, 440 * 2 ** ((note - 69) / 12), 9600);
      }));
      expect(worst[name], name).toBeLessThan(-55);
    }
    console.info('[synti] Störanteil neben den Obertönen (dB, schlechteste Note):', worst);
  });

  it('jeder sichtbare Schichtregler verändert den Klang messbar', () => {
    const sources: Record<LayerSource, object[]> = {
      va: [{ shape: 2 }, { shape: 3, unison: 3 }], wave: [{ wave: 1, unison: 3, morph: 0.2 }], fm: [{ fm: 3 }],
      grain: [{ sample: { url: 'intern:chor', name: 'c' } }], sample: [{ sample: { url: 'intern:saite', name: 's' } }],
    };
    for (const [source, variants] of Object.entries(sources)) for (const variant of variants) {
      const spec = { source, filter: 2, cutoff: 1500, reso: 0.3, envAmt: 0.4, key: 0.3, aS: 0.6, vel: 0.5, ...variant };
      const layer = sanitizePatch({ layers: [spec] }).layers[0];
      // Loslassen nach 0,35 s, damit auch die Ausklingzeiten hörbar sind.
      const render = (l: object) => {
        const bank = bankWith({ layers: [l] });
        bank.handle({ kind: 'note', on: true, note: 86, velocity: 0.5 });
        return run(bank, 0.7, [[0.35, () => bank.handle({ kind: 'note', on: false, note: 86 })]]);
      };
      const reference = render(layer);
      for (const key of visibleLayerKeys(layer)) {
        if (key === 'fm' || key === 'sample' || key === 'freeze' || key === 'loop') continue;
        const p = LAYER_PARAMS[key as LayerNumberKey], now = layer[key as LayerNumberKey];
        const far = Math.abs(p.max - now) > Math.abs(now - p.min) ? p.max : p.min;
        expect(difference(reference, render({ ...layer, [key]: far })), `${source}.${key}`).toBeGreaterThan(1);
      }
    }
  }, 60_000);

  it('Einfrieren und Loop der Sample-Schichten wirken', () => {
    const grain = (freeze: boolean) => playNote({ layers: [{ source: 'grain', sample: { url: 'intern:glas', name: 'g' }, gPos: 0, gSpray: 0.1, filter: 0, aS: 1, freeze }] }, 3).left;
    // Das Glas klingt aus: laufend wird es leiser, eingefroren nicht.
    const fall = (x: Float32Array) => rms(x, 2.5 * SR) / rms(x, 0.2 * SR, 0.7 * SR);
    expect(fall(grain(true))).toBeGreaterThan(1.3 * fall(grain(false)));
    const sample = (loop: boolean) => playNote({ layers: [{ source: 'sample', sample: { url: 'intern:chor', name: 'c' }, filter: 0, aS: 1, loop }] }, 2.5, 72).left;
    expect(rms(sample(true), 2.2 * SR)).toBeGreaterThan(0.02);
    expect(peak(sample(false), 2.2 * SR)).toBeLessThan(1e-4);
  });

  it('jeder Klangregler (LFO, Modhülle, Effekte, Weite, Glide) wirkt messbar', () => {
    const base = {
      layers: [{ ...open, shape: 2, unison: 3, filter: 2, cutoff: 1200 }],
      drive: 0.3, chorus: 0.3, delay: 0.5, delayTime: 0.1, reverb: 0.4, glide: 0.2,
      routes: [{ source: 1, target: 1, depth: 0.6 }, { source: 2, target: 3, depth: 0.6 }, { source: 3, target: 0, depth: 0.3 }],
      lfo1Rate: 6, lfo2Rate: 5,
    };
    const render = (p: Record<string, unknown>) => {
      const bank = bankWith(p);
      bank.handle({ kind: 'note', on: true, note: 48, velocity: 0.8, gate: 0.2 });
      return run(bank, 0.9, [[0.3, () => bank.handle({ kind: 'note', on: true, note: 72, velocity: 0.8, gate: 0.2 })]]);
    };
    const reference = render(base), clean = sanitizePatch(base);
    for (const p of Object.values(PATCH_PARAMS)) {
      const now = clean[p.key], far = Math.abs(p.max - now) > Math.abs(now - p.min) ? p.max : p.min;
      expect(difference(reference, render({ ...base, [p.key]: far })), p.key).toBeGreaterThan(1);
    }
  });

  it('Modulationsmatrix: jede Quelle und jedes Ziel wirkt', () => {
    const layer = { source: 'va', shape: 3, filter: 2, cutoff: 900, reso: 0.3, aS: 1 };
    const render = (l: object, routes: object[], velocity = 0.5) => playNote({ layers: [l], routes, lfo1Rate: 5, lfo2Rate: 7 }, 0.7, 72, velocity);
    for (let source = 1; source <= 7; source++) {
      expect(difference(render(layer, []), render(layer, [{ source, target: 1, depth: 1 }])), `Quelle ${source}`).toBeGreaterThan(1);
    }
    for (let target = 0; target < MOD_TARGETS.length; target++) {
      const l = target === 5 ? { source: 'fm', fm: 1, filter: 0 } : target === 6 ? { source: 'grain', sample: { url: 'intern:glas', name: 'g' }, gSpray: 0, filter: 0, aS: 1 } : layer;
      expect(difference(render(l, []), render(l, [{ source: 5, target, depth: 0.8 }])), MOD_TARGETS[target]).toBeGreaterThan(1);
    }
  });

  it('Filterarten und Cutoff formen das Spektrum wie benannt', () => {
    const at = (filter: number, hz: number, cutoff = 2000) => amplitudeAt(playNote({ layers: [{ ...open, shape: 2, filter, cutoff, reso: 0, key: 0 }] }, 0.6, 45).left, hz, SR, 9600);
    const ratio = (filter: number, hz: number) => 20 * Math.log10(at(filter, hz) / at(0, hz));
    expect(ratio(1, 8800)).toBeLessThan(-22); expect(ratio(1, 220)).toBeGreaterThan(-1);
    expect(ratio(2, 8800)).toBeLessThan(-44); expect(ratio(3, 220)).toBeLessThan(-34);
    expect(ratio(3, 8800)).toBeGreaterThan(-3); expect(ratio(4, 220)).toBeLessThan(-14);
    expect(ratio(4, 8800)).toBeLessThan(-8); expect(ratio(5, 1980)).toBeLessThan(-20);
    expect(centroid(playNote({ layers: [{ ...open, filter: 1, cutoff: 300 }] }).left, 4096)).toBeLessThan(500);
  });

  it('Taste los endet in Stille, die Quelle meldet sich ab', () => {
    const bank = bankWith({ layers: [{ aR: 0.1 }], reverb: 0.3 });
    bank.handle({ kind: 'note', on: true, note: 60, velocity: 0.8 });
    expect(rms(run(bank, 0.3).left)).toBeGreaterThan(0.02);
    bank.handle({ kind: 'note', on: false, note: 60 });
    run(bank, 8);
    expect(bank.voiceCount).toBe(0);
    expect(run(bank, 0.1).activeBlocks).toBe(0);
  });

  it('Stopp blendet in 5 ms aus und bleibt still', () => {
    const bank = bankWith({ layers: [open] });
    bank.handle({ kind: 'note', on: true, note: 60 });
    run(bank, 0.2);
    bank.handle({ kind: 'stop', kill: true });
    expect(peak(run(bank, 0.1).left, 0.01 * SR)).toBeLessThan(1e-6);
  });

  it('Stimmenzahl begrenzt: 40 Noten bleiben hörbar ohne Aussetzer', () => {
    const bank = bankWith({ layers: [open] });
    for (let i = 0; i < 40; i++) bank.handle({ kind: 'note', on: true, note: 30 + i, velocity: 0.8 });
    expect(bank.voiceCount).toBeLessThanOrEqual(14);
    const { left } = run(bank, 0.3);
    expect(left.every(Number.isFinite)).toBe(true);
    expect(rms(left)).toBeGreaterThan(0.05);
    expect(bank.voiceCount).toBe(10);
  });

  it('alle Presets klingen, bleiben im Pegel und enden', () => {
    for (const { group, patch } of SYNTI_PRESETS) {
      const bank = bankWith(patch);
      bank.handle({ kind: 'note', on: true, note: group === 'Bass' ? 40 : 60, velocity: 0.8 });
      const { left } = run(bank, 1);
      expect(rms(left), patch.name).toBeGreaterThan(0.008);
      expect(peak(left), patch.name).toBeLessThanOrEqual(1);
      bank.handle({ kind: 'note', on: false, note: group === 'Bass' ? 40 : 60 });
      run(bank, 14);
      expect(run(bank, 0.05).activeBlocks, patch.name).toBe(0);
    }
  }, 60_000);
});
