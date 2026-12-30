/**
 * drumsamplerMONK · Muster als Anschlagliste je Schritt
 * =====================================================
 * Eine Rechnung für Ton (Audio-Thread), Aufnahmeprotokoll, MIDI-Ausgang und Anzeige.
 */
import { DRUM_KITS } from '../../data/drumKits';
import type { AudioSample } from '../../data/samples';
import { isTrustedMediaUrl } from '../../utils/mediaUrlGuard';

export interface DrumStepHit { soundId: string; accent: number; /** Kit-Klang, der erklingt; fehlt, wenn `url` spielt. */ play?: string; url?: string }
export interface DrumSequence { kit: string; steps: DrumStepHit[][]; flam: boolean; roll: boolean }

export interface DrumSequenceInput {
  kit: string;
  patterns: Record<string, boolean[]>;
  stepSamples: Record<string, Record<number, AudioSample>>;
  bank: 'A' | 'B'; chain: boolean; stepCount: 16 | 32; flam: boolean; roll: boolean;
}

/** CHAIN spielt erst Bank A, dann Bank B, je mit voller Schrittzahl. */
export function buildDrumSequence(s: DrumSequenceInput): DrumSequence {
  const sounds = DRUM_KITS.find((k) => k.id === s.kit)?.sounds ?? [];
  const steps = Array.from({ length: s.chain ? s.stepCount * 2 : s.stepCount }, (_, i) => {
    const bank = s.chain ? (i < s.stepCount ? 'A' : 'B') : s.bank, step = i % s.stepCount;
    const hits: DrumStepHit[] = [];
    for (const sound of sounds) {
      const key = `${bank}:${s.kit}:${sound.id}`;
      if (!s.patterns[key]?.[step]) continue;
      const accent = step % 4 === 0 ? 1 : 0.72, sample = s.stepSamples[key]?.[step];
      if (!sample) { hits.push({ soundId: sound.id, accent, play: sound.id }); continue; }
      // F4-Fix: fremde Adressen nur nach Allowlist laden. Ohne Datei: passender Kit-Klang.
      if (sample.url) { hits.push({ soundId: sound.id, accent, ...(isTrustedMediaUrl(sample.url) ? { url: sample.url } : {}) }); continue; }
      const type = sample.type.toLowerCase();
      hits.push({ soundId: sound.id, accent, play: sounds.find((x) => type.includes(x.type) || x.type.includes(type))?.id });
    }
    return hits;
  });
  return { kit: s.kit, steps, flam: s.flam, roll: s.roll };
}

/** Muster im Audio-Thread: je Schritt die Klänge aus dem Sample-Speicher des Prozessors. */
export interface DrumPatternHit { id: string; gain: number; delaySec: number }
export type DrumPattern = DrumPatternHit[][];

export const drumKitSampleId = (kit: string, soundId: string): string => `drum:${kit}:${soundId}`;
export const padSampleId = (url: string): string => `pad:${url}`;
/** Pegel eines eigenen Klangs auf einem Schritt. */
const STEP_SAMPLE_GAIN = 0.9;

export function drumPattern(seq: DrumSequence): DrumPattern {
  return seq.steps.map((hits) => hits.flatMap((h): DrumPatternHit[] => {
    if (h.url) return [{ id: padSampleId(h.url), gain: STEP_SAMPLE_GAIN, delaySec: 0 }];
    if (!h.play) return [];
    const id = drumKitSampleId(seq.kit, h.play);
    return [
      { id, gain: h.accent, delaySec: 0 },
      ...(seq.flam ? [{ id, gain: h.accent * 0.6, delaySec: 0.03 }] : []),
      ...(seq.roll ? [0.04, 0.08].map((delaySec) => ({ id, gain: h.accent * 0.5, delaySec })) : []),
    ];
  }));
}
