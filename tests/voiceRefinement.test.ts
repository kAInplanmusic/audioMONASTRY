import { describe, expect, it } from 'vitest';
import { getVoicePreset, VOICE_PRESETS } from '../src/core/voice/voicePresets';
import { VoiceTtsSchema } from '../shared/schemas';
import { ttsVoice } from '../src/core/voice/VoiceMonkService';
import { midiToFrequency, renderMelodyWav } from '../src/core/voice/melody';

describe('VoiceMONK-Verfeinerung', () => {
  it('Voice-Presets liefern Optionen und Sprache, kein eigenes Modell', () => {
    const preset = getVoicePreset('dark-male-de');
    expect(preset?.options.gender).toBe('male');
    expect(preset?.options.character).toBe('dark');
    // Die Presets nannten bis 2026-12-27 ein Modell, das der Server mit 400 ablehnt: „Sprechen" ergab nur den Ersatzton.
    expect(preset?.language).toBe('de');
    for (const p of VOICE_PRESETS) expect(p).not.toHaveProperty('hfModel');
    expect(VOICE_PRESETS.length).toBeGreaterThanOrEqual(4);
  });

  it('Stimme, Charakter und Lautstärke kommen beim TTS-Modell an', () => {
    expect(ttsVoice({ gender: 'female', character: 'bright', loudness: 'loud' })).toEqual({
      speaker: 'Serena', instruct: 'Mit heller, klarer Stimme, laut und kräftig sprechen',
    });
    expect(ttsVoice({ gender: 'male', character: 'neutral', loudness: 'normal' })).toEqual({ speaker: 'Ryan', instruct: undefined });
    expect(VoiceTtsSchema.safeParse({ text: 'x', language: 'de', ...ttsVoice({ gender: 'male', character: 'dark' }) }).success).toBe(true);
  });

  it('midiToFrequency rechnet korrekt (A4 = 440 Hz)', () => {
    expect(midiToFrequency(69)).toBeCloseTo(440, 5);
  });

  it('renderMelodyWav erzeugt eine WAV-Datei aus Noten', () => {
    const blob = renderMelodyWav(
      [
        { lyric: 'Hal', midi: 60 },
        { lyric: 'lo', midi: 64, durationBeats: 2 },
      ],
      120,
    );
    expect(blob.type).toBe('audio/wav');
    expect(blob.size).toBeGreaterThan(44);
  });
});
