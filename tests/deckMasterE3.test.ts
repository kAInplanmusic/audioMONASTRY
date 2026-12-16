import { describe, expect, it } from 'vitest';
import { masterAfterStop, masterDeckSyncInput, planSync, pressMaster, sanitizeMasterDeck } from '../src/core/mixer/deckControls';

describe('E3 Master-Deck (reine Logik)', () => {
  it('MASTER-Taste setzt das Deck, erneutes Drücken am Master hebt es auf', () => {
    expect(pressMaster(null, 'L')).toBe('L');
    expect(pressMaster('L', 'R')).toBe('R');
    expect(pressMaster('R', 'R')).toBeNull();
  });

  it('Übergabe wie Pioneer: Master stoppt, anderes läuft → anderes wird Master', () => {
    expect(masterAfterStop('L', { L: false, R: true })).toBe('R');
    expect(masterAfterStop('R', { L: true, R: false })).toBe('L');
    expect(masterAfterStop('L', { L: false, R: false })).toBe('L');
    expect(masterAfterStop('L', { L: true, R: true })).toBe('L');
    expect(masterAfterStop(null, { L: true, R: true })).toBeNull();
  });

  it('gespeicherten Wert prüfen', () => {
    expect(sanitizeMasterDeck('L')).toBe('L');
    expect(sanitizeMasterDeck('R')).toBe('R');
    expect(sanitizeMasterDeck('X')).toBeNull();
    expect(sanitizeMasterDeck(undefined)).toBeNull();
  });

  it('SYNC folgt der effektiven BPM des Master-Decks, sonst null (Transport)', () => {
    const md = { trackBpm: 120, rate: 1.05, position: 10.5, firstBeatSec: 0.5, playing: true };
    const r = masterDeckSyncInput('R', 'L', md)!;
    expect(r.masterBpm).toBeCloseTo(126);
    expect(r.masterSeconds).toBeCloseTo(10 / 1.05);
    expect(r.masterPlaying).toBe(true);
    expect(masterDeckSyncInput('L', 'L', md)).toBeNull();
    expect(masterDeckSyncInput('R', null, md)).toBeNull();
    expect(masterDeckSyncInput('R', 'L', null)).toBeNull();
    expect(masterDeckSyncInput('R', 'L', { ...md, trackBpm: undefined })).toBeNull();
  });

  it('planSync mit Master-Deck-Eingabe: Rate auf dessen BPM, Phase auf dessen Takt', () => {
    const md = { trackBpm: 126, rate: 1, position: 2, firstBeatSec: 0, playing: true };
    const plan = planSync({
      trackBpm: 120, deckPosition: 0, deckPlaying: true,
      grid: { version: 1, sampleRate: 48000, bpm: 120, firstBeatOffsetSamples: 0, beatsPerBar: 4, confidence: 1 },
      ...masterDeckSyncInput('R', 'L', md)!,
    })!;
    expect(plan.rate).toBeCloseTo(1.05);
    expect(plan.seekTo).not.toBeNull();
  });
});
