/**
 * audioMONASTRY · VoiceMONK Voice-Presets
 * ========================================
 * Benannte Stimmen mit Voice-Optionen und Sprache; das TTS-Modell bestimmt der Server.
 */
import type { VoiceOptions } from './VoiceMonkService';

export interface VoicePreset {
  id: string;
  name: string;
  language: string;
  options: VoiceOptions;
}

export const VOICE_PRESETS: VoicePreset[] = [
  {
    id: 'dark-male-de',
    name: 'Dunkler Mann (de)',
    language: 'de',
    options: { gender: 'male', character: 'dark', loudness: 'soft' },
  },
  {
    id: 'bright-female-de',
    name: 'Helle Frau (de)',
    language: 'de',
    options: { gender: 'female', character: 'bright', loudness: 'normal' },
  },
  {
    id: 'neutral-female-en',
    name: 'Neutrale Frau (en)',
    language: 'en',
    options: { gender: 'female', character: 'neutral', loudness: 'normal' },
  },
  {
    id: 'dark-male-en',
    name: 'Dunkler Mann (en)',
    language: 'en',
    options: { gender: 'male', character: 'dark', loudness: 'soft' },
  },
];

export function getVoicePreset(id: string): VoicePreset | undefined {
  return VOICE_PRESETS.find((p) => p.id === id);
}
