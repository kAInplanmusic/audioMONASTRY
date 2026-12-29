/**
 * audioMONASTRY · Effektstufe für die Browser-Szene (V8)
 * ======================================================
 * Rückfall ohne Pod: Bilder und Clips laufen durch dieselbe Kette wie auf dem Pod (`mediaFx` mit den 25 Effekten,
 * Effekt-Regie und Modulation des Autopiloten). Gerendert wird in eine eigene WebGL-Fläche; der Referenzpfad
 * (Canvas2D) legt das Ergebnis als ein Bild auf. Ohne WebGL oder bei Medien fremder Herkunft (als Textur
 * gesperrt) liefert `render` null, und die Show zeichnet wie bisher direkt.
 */
import type { VisualAutopilot } from '../core/visual/autopilot';
import { blendParams, mapAudioToParams } from '../core/visual/audioReactive';
import { createDirector, directEffects, orderPicks, type EffectPick } from '../core/visual/effects/registry';
import { applyLayerRole } from '../core/visual/layerRoles';
import type { VisualLook } from '../core/visual/visAgent';
import { createMediaFxRenderer } from '../core/visual/mediaFx';
import type { AudioFeatures, VisualParams } from '../core/visual/types';

type Media = HTMLVideoElement | HTMLImageElement;

export interface StageScene { current: Media | null; previous: Media | null; fade: number; blend?: number; topOpacity?: number }

export interface EffectStage {
  render(scene: StageScene, autopilot: VisualAutopilot, features: AudioFeatures, nowMs: number, width: number, height: number, look?: VisualLook | null): HTMLCanvasElement | null;
  /** Effekt-IDs des letzten Bildes (Diagnose). */
  readonly effects: readonly string[];
  dispose(): void;
}

const SMOOTHING = 0.35;
const TINT = 0.2;

/** Nur Medien derselben Herkunft (oder data:/blob:) lassen sich als Textur laden. */
function usable(media: Media): boolean {
  const src = media.currentSrc || media.src;
  if (src.startsWith('data:') || src.startsWith('blob:')) return true;
  try { return new URL(src, location.href).origin === location.origin; } catch { return false; }
}

export function createEffectStage(canvas: HTMLCanvasElement = document.createElement('canvas')): EffectStage | null {
  const fx = createMediaFxRenderer(canvas);
  if (!fx) return null;
  let lost = false;
  canvas.addEventListener('webglcontextlost', () => { lost = true; });
  let director = createDirector();
  let params: VisualParams | null = null;
  let effects: readonly string[] = [];

  return {
    get effects() { return effects; },
    render(scene, autopilot, features, nowMs, width, height, look) {
      const media = scene.current;
      if (lost || !media || !usable(media)) return null;
      if (canvas.width !== width || canvas.height !== height) fx.resize(width, height);
      const timeS = nowMs / 1000;
      const frame = autopilot.frame;
      const target = mapAudioToParams(applyLayerRole(features, media instanceof HTMLVideoElement ? 'clip' : 'image'), frame.preset, timeS);
      params = params ? blendParams(params, target, SMOOTHING) : target;
      // Regie-Vorgabe wie auf dem Pod: feste Liste (Musikbezug steckt in den Shadern), aus, oder automatische Wahl.
      let picks: EffectPick[] = [];
      if (Array.isArray(look?.effects)) picks = orderPicks(look.effects);
      else if (look?.effects !== 'off') {
        const directed = directEffects(director, features, nowMs, autopilot.directorKey, { max: frame.phase.maxEffects, seed: autopilot.seed });
        director = directed.state;
        picks = autopilot.modulate(directed.picks, features);
      }
      effects = picks.map((p) => p.id);
      const previous = scene.previous && scene.previous !== media && usable(scene.previous) ? scene.previous : null;
      fx.render(frame.preset, autopilot.modulateParams(params, features), features, timeS,
        { current: media, previous, mix: scene.fade, blend: scene.blend, topOpacity: scene.topOpacity }, picks, autopilot.seed,
        autopilot.paletteSource ? { tint: frame.palette[0], tintAmount: TINT } : undefined);
      return canvas;
    },
    dispose() { fx.dispose(); },
  };
}
