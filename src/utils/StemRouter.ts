import { loadTitleOnDesk } from '../core/mixer/deskLoad';
// src/utils/StemRouter.ts
import { audioEngine } from './audioEngine';
import { TrackType } from '../types';

/** DCT-115: Zentrale Stem-Taxonomie + Kanal-Mapping (4-Stem Demucs, 5-Stem Fallback). */
export const STEM_CHANNEL_MAP: Record<string, TrackType> = {
  vocals: 'channel5',
  melody: 'channel6',
  highs: 'channel8',
  mids: 'channel8',
  lows: 'channel7',
  drums: 'channel6',
  bass: 'channel7',
  other: 'channel8',
};

/** Unknown Stem → deterministischer Fallback (channel8). */
export const resolveStemChannel = (stemType: string): TrackType =>
  STEM_CHANNEL_MAP[stemType] || 'channel8';

export const routeStemToMixer = (stemType: string, stemUrl: string): TrackType | null => {
  // Jeder Stem bekommt einen eigenen freien Pultkanal; ohne Mixer der feste Bus (nur eigene Quelle).
  const res = loadTitleOnDesk({ track: { id: `stem-${stemType}`, name: `Stem ${stemType}`, artist: 'stemMONK', url: stemUrl } });
  if (typeof res !== 'string') return res.bus;
  // Pult voll: nie das Sample einer laufenden Quelle überschreiben; der Stem liegt in der Bibliothek.
  if (audioEngine.isMainHolderActive?.()) { console.warn(`[stem] ${stemType}:`, res); return null; }
  const channel = resolveStemChannel(stemType);
  void audioEngine.loadTrackSample(channel, stemUrl);
  return channel;
};
