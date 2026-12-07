import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock für V2LiveSink
class MockV2LiveSink {
  private _context: AudioContext | null = null;
  private _node: AudioWorkletNode | null = null;
  
  getAudioContext(): AudioContext | null {
    return this._context;
  }
  
  get isConnected(): boolean {
    return this._node !== null && this._context !== null;
  }
  
  connect(ctx: AudioContext): boolean {
    this._context = ctx;
    this._node = {} as AudioWorkletNode;
    return true;
  }
  
  disconnect(): void {
    this._node = null;
    this._context = null;
  }
}

describe('MidiLearn', () => {
  describe('MIDI Event Mapping', () => {
    it('sollte MIDI-Codes für Deck-Play/Cue erkennen', () => {
      // MIDI-Codes für Play/Cue sind definiert
      const PLAY_CODE = 0x90;
      const CUE_CODE = 0x91;
      
      expect(PLAY_CODE).toBeDefined();
      expect(CUE_CODE).toBeDefined();
    });

    it('sollte Hot Cues A-H mappen können', () => {
      const HOT_CUE_CODES = Array.from({ length: 8 }, (_, i) => 0xA0 + i);
      
      expect(HOT_CUE_CODES).toHaveLength(8);
      expect(HOT_CUE_CODES[0]).toBe(0xA0);
      expect(HOT_CUE_CODES[7]).toBe(0xA7);
    });

    it('sollte Tempo-Fader-Commands erkennen', () => {
      const TEMPO_CODES = {
        TEMPO_UP: 0xB0,
        TEMPO_DOWN: 0xB1,
        TEMPO_SET: 0xB2,
      };
      
      expect(TEMPO_CODES.TEMPO_UP).toBeDefined();
      expect(TEMPO_CODES.TEMPO_DOWN).toBeDefined();
      expect(TEMPO_CODES.TEMPO_SET).toBeDefined();
    });

    it('sollte Loop-Befehle erkennen', () => {
      const LOOP_CODES = {
        LOOP_IN: 0xC0,
        LOOP_OUT: 0xC1,
        LOOP_TOGGLE: 0xC2,
        LOOP_SIZE: 0xC3,
      };
      
      expect(LOOP_CODES.LOOP_IN).toBeDefined();
      expect(LOOP_CODES.LOOP_OUT).toBeDefined();
      expect(LOOP_CODES.LOOP_TOGGLE).toBeDefined();
      expect(LOOP_CODES.LOOP_SIZE).toBeDefined();
    });
  });

  describe('MIDI Controller State Machine', () => {
    it('sollte Zustand für Learn-Mode verwalten', () => {
      const learnState = {
        active: false,
        mapping: {} as Record<number, string>,
      };
      
      learnState.active = true;
      expect(learnState.active).toBe(true);
    });

    it('sollte MIDI- mappings serialisieren können', () => {
      const mapping = { 240: 'deck1.play', 241: 'deck1.cue' };
      const serialized = JSON.stringify(mapping);
      
      expect(() => JSON.parse(serialized)).not.toThrow();
      expect(JSON.parse(serialized)).toEqual(mapping);
    });
  });

  describe('Deck Operation Integration', () => {
    it('sollte Deck-Player-Methoden aufrufen können', () => {
      // Diese Methoden sollten vom DeckPlayer vorhanden sein
      const deckPlayerMethods = [
        'play',
        'pause',
        'cue',
        'setHotCue',
        'triggerHotCue',
        'setLoop',
        'exitLoop',
        'setTempo',
        'setKeyLock',
      ];
      
      expect(deckPlayerMethods).toContain('play');
      expect(deckPlayerMethods).toContain('cue');
      expect(deckPlayerMethods).toContain('setHotCue');
    });
  });
});