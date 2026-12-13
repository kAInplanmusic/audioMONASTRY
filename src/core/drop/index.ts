/**
 * dropMONK – Core Drop Engine
 * ==========================
 * Zentrale Exports für Drop Engine Core
 */

// Types & Constants
export * from './types/DropProfile';

// Audio-Adapter (Interface-Boundary zur App-Schicht)
export { setDropAudioAdapter, getDropAudioAdapter } from './DropAudioAdapter';
export type { DropAudioAdapter, DropMixerChannelSnapshot } from './DropAudioAdapter';

// Core Services
export { DropContextAnalyzer, dropContextAnalyzer } from './DropContextAnalyzer';
export type { AudioContext,   } from './DropContextAnalyzer';

export {  aiDropGenerator } from './AiDropGenerator';
;

export { DropEngine, dropEngine } from './DropEngine';
;

export { DropPresetStore, dropPresetStore } from './DropPresetStore';

// Phase 3 Bridges
export { MixerBridge, mixerBridge } from './MixerBridge';
;

// Spektral-Kern + Analyser-Tap (SSOT DSP-P2-003: echte FFT-Bänder statt Kanal-Pegel)
export { computeSpectrum, createSpectrum,    } from './spectrum';
export type {
  DropSpectrum,
  
  
  SpectrumFrame,
  
} from './spectrum';
export { readAnalyserFrame, createFrameBuffer, DEFAULT_SAMPLE_RATE } from './spectrumTap';
export type { AnalyserLike } from './spectrumTap';
;

export { PluginParameterBridge,  } from './PluginParameterBridge';
;

;
;

export { ClockBridge, clockBridge } from './ClockBridge';
;

// Server-/Fallback-Generator (rein, ohne Plattform-APIs)
export {
  buildDropPrompt,
  sanitizeAiDropResponse,
  generateDeterministicDrop,
  extractJsonBlock,
  
  barsToMs,
  
  
} from './DropTemplateGenerator';
;

// DROP-P1-001: hoerbarer KI-Drop (ACE-Step XL Turbo, RP3) ueber den Server.
export {
  AUDIO_DROP_ENDPOINT,
  AudioDropError,
  audioDropProfile,
  isAudioDropProfile,
  playAudioDrop,
  projectKeyForDrop,
  requestAudioDrop,
} from './AudioDropClient';
export type { AudioDropProfile,   AudioDropResult } from './AudioDropClient';
