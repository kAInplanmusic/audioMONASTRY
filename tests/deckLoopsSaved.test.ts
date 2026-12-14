import { describe, expect, it } from 'vitest';
import {
  MAX_SAVED_LOOPS, deleteSavedLoop, loopDouble, loopHalve, recallSavedLoop, sanitizeSavedLoops, saveLoop,
} from '../src/core/mixer/deckLoops';
import { restoreState } from '../src/components/mixer/MixerDesk';
import { readPluginSettings, setPluginSettingsHolderCheck, writePluginSettings } from '../src/utils/pluginSettings';

describe('G1 Loop halbieren/verdoppeln', () => {
  it('halbiert mit festem Anfang und Untergrenze 1/32 Beat', () => {
    expect(loopHalve({ start: 2, end: 4, on: true }, 120)).toEqual({ start: 2, end: 3, on: true });
    // 120 BPM: Beat 0,5 s → 1/32 Beat = 0,015625 s
    expect(loopHalve({ start: 2, end: 2.02, on: true }, 120)).toEqual({ start: 2, end: 2.015625, on: true });
    const min = { start: 2, end: 2.015625, on: true };
    expect(loopHalve(min, 120)).toBe(min);
    expect(loopHalve(null, 120)).toBeNull();
    const open = { start: 1, end: 0, on: false };
    expect(loopHalve(open, 120)).toBe(open);
  });
  it('verdoppelt mit festem Anfang, geklemmt auf Titellänge', () => {
    expect(loopDouble({ start: 2, end: 3, on: false }, 100)).toEqual({ start: 2, end: 4, on: false });
    expect(loopDouble({ start: 2, end: 3, on: true }, 3.5)).toEqual({ start: 2, end: 3.5, on: true });
    const full = { start: 2, end: 3, on: true };
    expect(loopDouble(full, 3)).toBe(full);
    expect(loopDouble(full, NaN)).toBe(full);
  });
});

describe('G1 gespeicherte Loops', () => {
  it('speichert, verwirft Doppelte, begrenzt auf 8, ruft ab und löscht', () => {
    let list = saveLoop([], { start: 1, end: 2, on: true });
    expect(list).toEqual([{ start: 1, end: 2 }]);
    expect(saveLoop(list, { start: 1, end: 2, on: false })).toBe(list);
    expect(saveLoop(list, { start: 1, end: 0, on: false })).toBe(list);
    for (let i = 0; i < 10; i++) list = saveLoop(list, { start: 10 + i, end: 11 + i, on: true });
    expect(list).toHaveLength(MAX_SAVED_LOOPS);
    expect(recallSavedLoop(list, 1)).toEqual({ start: 10, end: 11, on: true });
    expect(recallSavedLoop(list, 9)).toBeNull();
    const del = deleteSavedLoop(list, 0);
    expect(del).toHaveLength(7);
    expect(del[0]).toEqual({ start: 10, end: 11 });
    expect(deleteSavedLoop(list, 99)).toBe(list);
  });
  it('sanitizeSavedLoops verwirft Ungültiges', () => {
    expect(sanitizeSavedLoops('x')).toEqual([]);
    expect(sanitizeSavedLoops([{ start: 1, end: 2 }, { start: 3, end: 1 }, null, { start: -1, end: 2 }, { start: NaN, end: 2 }]))
      .toEqual([{ start: 1, end: 2 }]);
    expect(sanitizeSavedLoops(Array.from({ length: 12 }, (_, i) => ({ start: i, end: i + 1 })))).toHaveLength(8);
  });
  it('Session-Rundlauf: Loop-Liste und aktiver Loop überleben den Halterwechsel', () => {
    const desk = restoreState(null);
    desk.left = { ...desk.left, saved: [{ start: 9, end: 10 }] };
    // Nicht-Halter schreibt nichts.
    setPluginSettingsHolderCheck(() => false);
    writePluginSettings('mixer', { desk });
    expect(readPluginSettings('mixer')).toBeNull();
    setPluginSettingsHolderCheck((id) => id === 'mixer');
    desk.left = { ...desk.left, loop: { start: 4, end: 4.25, on: true }, saved: [{ start: 1, end: 2 }, { start: 4, end: 4.5 }] };
    writePluginSettings('mixer', { desk });
    const back = restoreState(JSON.parse(JSON.stringify(readPluginSettings('mixer'))));
    expect(back.left.saved).toEqual([{ start: 1, end: 2 }, { start: 4, end: 4.5 }]);
    expect(back.left.loop).toEqual({ start: 4, end: 4.25, on: true });
    expect(back.right.saved).toEqual([]);
  });
});
