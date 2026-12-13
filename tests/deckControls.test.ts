import { describe, expect, it } from 'vitest';
import { cueButton, hotCueClear, hotCueClick, planSync } from '../src/core/mixer/deckControls';
import type { BeatGridInfo } from '../src/audio/beat/beatGridModel';

const grid = (bpm: number, firstBeatSec = 0): BeatGridInfo => ({
  version: 1, sampleRate: 48000, bpm, firstBeatOffsetSamples: firstBeatSec * 48000, beatsPerBar: 4, confidence: 1,
});

describe('planSync (SYNC-Taste)', () => {
  const base = { masterBpm: 126, deckPosition: 10, deckPlaying: false, masterSeconds: 0.5, masterPlaying: false };

  it('setzt die Rate auf die Master-BPM ohne Sprung, wenn nicht beide laufen', () => {
    const plan = planSync({ ...base, trackBpm: 120, grid: null })!;
    expect(plan.rate).toBeCloseTo(1.05);
    expect(plan.pitch).toBeCloseTo(0.625);
    expect(plan.seekTo).toBeNull();
  });

  it('bevorzugt die BPM des Beatgrids vor der Katalog-BPM', () => {
    const plan = planSync({ ...base, trackBpm: 100, grid: grid(120) })!;
    expect(plan.rate).toBeCloseTo(1.05);
  });

  it('klemmt auf ±8 %', () => {
    expect(planSync({ ...base, trackBpm: 100, masterBpm: 140, grid: null })!.pitch).toBe(1);
  });

  it('gleicht die Phase auf den nächsten Takt an, wenn Deck und Master laufen', () => {
    const plan = planSync({ ...base, masterBpm: 120, trackBpm: 120, grid: grid(120), deckPlaying: true, masterPlaying: true })!;
    expect(plan.rate).toBe(1);
    expect(plan.seekTo).toBeCloseTo(10.5);
  });

  it('kein Sprung, wenn schon taktgleich', () => {
    const plan = planSync({ ...base, masterBpm: 120, trackBpm: 120, masterSeconds: 2, grid: grid(120), deckPlaying: true, masterPlaying: true })!;
    expect(plan.seekTo).toBeNull();
  });

  it('ohne bekannte BPM: nichts tun', () => {
    expect(planSync({ ...base, trackBpm: undefined, grid: null })).toBeNull();
  });
});

describe('cueButton (CUE wie am CDJ)', () => {
  it('Pause: Drücken setzt Cue und spielt, Loslassen springt zurück', () => {
    const down = cueButton('down', { playing: false, previewing: false });
    expect(down).toEqual({ ops: ['setCue', 'play'], previewing: true });
    const up = cueButton('up', { playing: true, previewing: down.previewing });
    expect(up).toEqual({ ops: ['stopToCue'], previewing: false });
  });

  it('Spielen: Drücken springt zum Cue und pausiert; Loslassen tut nichts', () => {
    expect(cueButton('down', { playing: true, previewing: false })).toEqual({ ops: ['stopToCue'], previewing: false });
    expect(cueButton('up', { playing: false, previewing: false })).toEqual({ ops: [], previewing: false });
  });

  it('wiederholtes Down während Vorhören ändert nichts', () => {
    expect(cueButton('down', { playing: true, previewing: true })).toEqual({ ops: [], previewing: true });
  });
});

describe('hotCueClick (Hot Cues A–H)', () => {
  const empty = Array(8).fill(-1) as number[];

  it('leer: speichert die Position im Titel', () => {
    const act = hotCueClick(empty, 2, { loaded: true, position: 42.5 });
    expect(act).toEqual({ kind: 'set', cues: [-1, -1, 42.5, -1, -1, -1, -1, -1] });
  });

  it('belegt: springt zur gespeicherten Position', () => {
    const cues = hotCueClear(empty, 0).map((c, i) => (i === 3 ? 12 : c));
    expect(hotCueClick(cues, 3, { loaded: true, position: 99 })).toEqual({ kind: 'jump', position: 12 });
  });

  it('ohne geladenen Titel oder ungültigen Index: nichts', () => {
    expect(hotCueClick(empty, 0, { loaded: false, position: 5 })).toEqual({ kind: 'none' });
    expect(hotCueClick(empty, 8, { loaded: true, position: 5 })).toEqual({ kind: 'none' });
    expect(hotCueClick(empty, 0, { loaded: true, position: Number.NaN })).toEqual({ kind: 'none' });
  });

  it('Doppelklick löscht', () => {
    expect(hotCueClear([1, 2, 3, -1, -1, -1, -1, -1], 1)).toEqual([1, -1, 3, -1, -1, -1, -1, -1]);
  });
});
