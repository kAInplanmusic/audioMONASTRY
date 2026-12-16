import { describe, expect, it } from 'vitest';
import { MelodyTracker, PITCH_CLASS_NAMES, chromaFromSpectrum, pitchClassOf } from '../src/core/visual/melodyFeatures';
import { applyLayerRole } from '../src/core/visual/layerRoles';
import { mapAudioToParams, normalizeFeatures } from '../src/core/visual/audioReactive';
import { IDLE_AUDIO_FEATURES } from '../src/core/visual/types';
import { VISUAL_PRESETS } from '../src/core/visual/visualPresets';

const SR = 48000;
const FFT = 8192;

/** Byte-Spektrum eines synthetischen Tons (Grundton + 2 Obertöne), wie getByteFrequencyData (dB → 0..255). */
function toneSpectrum(hz: number, harmonics = [1, 0.5, 0.25]): Uint8Array {
  const n = FFT / 2;
  const mag = new Float64Array(n);
  const hzPerBin = SR / FFT;
  harmonics.forEach((amp, h) => {
    const f = hz * (h + 1);
    const center = f / hzPerBin;
    for (let i = Math.floor(center) - 3; i <= Math.ceil(center) + 3; i += 1) {
      if (i < 0 || i >= n) continue;
      const d = i - center;
      mag[i] += amp * Math.exp(-d * d); // Fensterkeule
    }
  });
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) {
    const db = 20 * Math.log10(mag[i] + 1e-9);
    out[i] = Math.max(0, Math.min(255, Math.round(((db + 100) / 100) * 255)));
  }
  return out;
}

const C_MAJOR_MIDI = [60, 62, 64, 65, 67, 69, 71, 72];
const hzOf = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

describe('V7 Melodie-Signal', () => {
  it('pitchClassOf: A4 = A, C4 = C', () => {
    expect(PITCH_CLASS_NAMES[pitchClassOf(440)]).toBe('A');
    expect(PITCH_CLASS_NAMES[pitchClassOf(261.63)]).toBe('C');
  });

  it('C-Dur-Tonleiter ergibt die richtigen Tonklassen, steigenden Verlauf und Onsets bei Tonwechseln', () => {
    const tracker = new MelodyTracker();
    const names: string[] = [];
    let maxContour = -1;
    let onsets = 0;
    for (const midi of C_MAJOR_MIDI) {
      const spec = toneSpectrum(hzOf(midi));
      for (let frame = 0; frame < 4; frame += 1) {
        const m = tracker.read(spec, SR, FFT);
        if (frame === 0 && m.melodyOnset > 0.2) onsets += 1;
        if (frame === 3) {
          names.push(PITCH_CLASS_NAMES[Math.round(m.melodyPitch * 12) % 12]);
          expect(m.melodyStrength).toBeGreaterThan(0.3);
          expect(m.chroma).toHaveLength(12);
        }
        maxContour = Math.max(maxContour, m.melodyContour);
      }
    }
    expect(names).toEqual(['C', 'D', 'E', 'F', 'G', 'A', 'B', 'C']);
    expect(maxContour).toBeGreaterThan(0.2);
    expect(onsets).toBeGreaterThanOrEqual(7);
  });

  it('absteigende Tonleiter ergibt fallenden Verlauf', () => {
    const tracker = new MelodyTracker();
    let minContour = 1;
    for (const midi of [...C_MAJOR_MIDI].reverse()) {
      const spec = toneSpectrum(hzOf(midi));
      for (let frame = 0; frame < 3; frame += 1) minContour = Math.min(minContour, tracker.read(spec, SR, FFT).melodyContour);
    }
    expect(minContour).toBeLessThan(-0.2);
  });

  it('Stille: keine Klarheit, kein Onset', () => {
    const m = new MelodyTracker().read(new Uint8Array(FFT / 2), SR, FFT);
    expect(m.melodyStrength).toBe(0);
    expect(m.melodyOnset).toBe(0);
    expect(chromaFromSpectrum(new Uint8Array(0), SR, FFT, new Float32Array(12))).toBe(0);
  });

  it('Tonklasse → Farbton; ohne Melodie unverändert', () => {
    const preset = VISUAL_PRESETS[0];
    const base = mapAudioToParams(IDLE_AUDIO_FEATURES, preset, 0).hue;
    const g = mapAudioToParams({ ...IDLE_AUDIO_FEATURES, melodyPitch: 7 / 12, melodyStrength: 1 }, preset, 0).hue;
    const e = mapAudioToParams({ ...IDLE_AUDIO_FEATURES, melodyPitch: 4 / 12, melodyStrength: 1 }, preset, 0).hue;
    expect(g).not.toBe(e);
    const pull = (target: number, hue: number) => Math.abs(((target - hue + 540) % 360) - 180);
    expect(pull(210, g)).toBeLessThan(pull(210, base) + 1e-9);
    expect(mapAudioToParams({ ...IDLE_AUDIO_FEATURES, melodyPitch: 0.5, melodyStrength: 0 }, preset, 0).hue).toBe(base);
  });

  it('Bilder folgen der Melodie, Clips nicht', () => {
    const f = normalizeFeatures({ ...IDLE_AUDIO_FEATURES, mid: 0.1, melodyStrength: 0.8, melodyOnset: 0.9, melodyContour: 1 });
    const img = applyLayerRole(f, 'image');
    expect(img.mid).toBeCloseTo(0.96);
    expect(img.onset).toBeCloseTo(0.9);
    expect(img.treble).toBeGreaterThan(0.4);
    expect(applyLayerRole(f, 'clip').onset).toBe(0);
    // Ohne Melodie-Signal bleibt der Mitten/Höhen-Ersatz.
    expect(applyLayerRole({ ...IDLE_AUDIO_FEATURES, mid: 0.5 }, 'image').mid).toBeCloseTo(0.625);
  });
});
