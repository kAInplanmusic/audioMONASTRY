/**
 * D4: Halterwechsel – alle Deck-Felder und das Master-Deck überleben den Weg
 * über die Mixer-Session (JSON vom Server, restoreState beim neuen Halter).
 * DeckPlayer.serialize()/deserialize() ist entfallen; die Session ist die Quelle.
 */
import { describe, expect, it } from 'vitest';
import { restoreState } from '../src/components/mixer/MixerDesk';
import { freshSide } from '../src/components/mixer/DeckControllers';

describe('D4 Session-Weg beim Halterwechsel', () => {
  const left = {
    ...freshSide('cdj', 1),
    cue: 12.5, cues: [1, -1, 3.25, -1, -1, -1, -1, 40], pitch: 0.5,
    loop: { start: 4, end: 6, on: true }, saved: [{ start: 8, end: 10 }], quant: true, slip: true, keyLock: true,
  };

  it('Cue, Hot Cues, Loop, gespeicherte Loops, Rate, Quant, Slip, Key Lock und Master überleben', () => {
    const fromServer = JSON.parse(JSON.stringify({ desk: { ...restoreState(null), left, deckMaster: 'R' } }));
    const desk = restoreState(fromServer);
    expect(desk.left.cue).toBe(12.5);
    expect(desk.left.cues).toEqual(left.cues);
    expect(desk.left.loop).toEqual(left.loop);
    expect(desk.left.saved.map((l) => [l.start, l.end])).toEqual([[8, 10]]);
    expect(desk.left.pitch).toBe(0.5);
    expect(desk.left.quant).toBe(true);
    expect(desk.left.slip).toBe(true);
    expect(desk.left.keyLock).toBe(true);
    expect(desk.deckMaster).toBe('R');
  });

  it('ungültiges oder fehlendes Master-Deck wird null', () => {
    expect(restoreState({ desk: { deckMaster: 'nix' } }).deckMaster).toBeNull();
    expect(restoreState(null).deckMaster).toBeNull();
  });
});
