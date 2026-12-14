import { describe, expect, it } from 'vitest';
import {
  camelotToKeyName, deckSemitoneShift, effectiveDeckKey, formatDeckKey, keyCompatibility, parseCamelot, transposeCamelot,
} from '../src/core/mixer/deckKey';

const k = (v: string) => {
  const p = parseCamelot(v);
  if (!p) throw new Error(v);
  return p;
};

describe('F3 deckKey', () => {
  it('Camelot → Tonart', () => {
    expect(camelotToKeyName(k('8A'))).toBe('Am');
    expect(camelotToKeyName(k('8B'))).toBe('C');
    expect(camelotToKeyName(k('1B'))).toBe('B');
    expect(camelotToKeyName(k('5A'))).toBe('Cm');
    expect(camelotToKeyName(k('11b'))).toBe('A');
    expect(parseCamelot('13A')).toBeNull();
    expect(parseCamelot('Am')).toBeNull();
  });

  it('transponiert um Halbtöne', () => {
    expect(transposeCamelot(k('8B'), 1)).toEqual(k('3B')); // C → C#
    expect(transposeCamelot(k('8A'), -1)).toEqual(k('1A')); // Am → G#m
    expect(transposeCamelot(k('8A'), 12)).toEqual(k('8A'));
  });

  it('Rate → Halbtöne (12·log2(rate), gerundet)', () => {
    expect(deckSemitoneShift(1, false)).toBe(0);
    expect(deckSemitoneShift(1.08, false)).toBe(1); // +1,33
    expect(deckSemitoneShift(0.92, false)).toBe(-1);
    expect(deckSemitoneShift(1.02, false)).toBe(0);
    expect(deckSemitoneShift(2 ** (2 / 12), false)).toBe(2);
    // Ohne echten Time-Stretch (F2) verschiebt die Rate auch mit Key Lock.
    expect(deckSemitoneShift(1.08, true)).toBe(1);
    const v = effectiveDeckKey('8A', 1.08, false);
    expect(v).toEqual({ camelot: '3A', name: 'A#m', shift: 1 }); // Am → A#m
    expect(formatDeckKey(v)).toBe('A#m · 3A (+1)');
    expect(formatDeckKey(effectiveDeckKey('8A', 1, false))).toBe('Am · 8A');
  });

  it('Verträglichkeit', () => {
    expect(keyCompatibility('8A', '8A')).toBe('same');
    expect(keyCompatibility('8A', '9A')).toBe('adjacent');
    expect(keyCompatibility('12B', '1B')).toBe('adjacent');
    expect(keyCompatibility('8A', '8B')).toBe('relative');
    expect(keyCompatibility('8A', '9B')).toBe('clash');
    expect(keyCompatibility('8A', '3A')).toBe('clash');
  });

  it('fehlende Analyse → "–"', () => {
    expect(effectiveDeckKey(undefined, 1.04, false)).toBeNull();
    expect(effectiveDeckKey('', 1, false)).toBeNull();
    expect(formatDeckKey(null)).toBe('–');
    expect(keyCompatibility(undefined, '8A')).toBeNull();
  });
});

describe('camelotFromAnalysis', () => {
  it('nimmt den Tonartnamen vor einem alten gespeicherten Camelot-Wert', async () => {
    const { camelotFromAnalysis } = await import('../src/core/mixer/deckKey');
    expect(camelotFromAnalysis({ key: 'Cm', camelot: '8A' })).toBe('5A');
    expect(camelotFromAnalysis({ key: 'Am', camelot: '8A' })).toBe('8A');
    expect(camelotFromAnalysis({ key: 'Bbm' })).toBe('3A');
    expect(camelotFromAnalysis({ key: 'C' })).toBe('8B');
    expect(camelotFromAnalysis({ camelot: '11B' })).toBe('11B');
    expect(camelotFromAnalysis({ key: '', camelot: 'x' })).toBeNull();
    expect(camelotFromAnalysis(null)).toBeNull();
  });
});
