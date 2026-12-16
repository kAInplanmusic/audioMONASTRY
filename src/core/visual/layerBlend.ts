/**
 * audioMONASTRY · VisualMONK – V8.2 Mischmodi und Deckkraft der Ebenen
 * ====================================================================
 * Zwei Medien-Ebenen liegen übereinander: die aktuelle Szene (Basis) und die vorherige als „Geisterebene".
 * Der automatische Regisseur wählt je Szene geseedet, ob und wie die Geisterebene stehen bleibt:
 * Mischmodus (Add, Screen, Multiply, Difference, Overlay) und Deckkraft, passend zur Phase.
 * Während des Überblendens gilt immer der normale Crossfade (kein Sprung am Szenenwechsel); die Geisterebene
 * blendet erst danach weich im gewählten Modus ein. Die Formeln stehen hier und im Shader (`mediaFx.ts`) gleich.
 */
import { clamp01, mulberry32, hashU32, pickWeighted, smoothstep } from './visRng';

export const BLEND_MODES = ['normal', 'add', 'screen', 'multiply', 'difference', 'overlay'] as const;
export type BlendMode = (typeof BLEND_MODES)[number];

export function blendIndex(mode: BlendMode): number {
  return BLEND_MODES.indexOf(mode);
}

/** Referenz der Shader-Formel je Kanal (Basis `b`, obere Ebene `a`, beide 0..1). */
export function blendChannel(mode: BlendMode, b: number, a: number): number {
  switch (mode) {
    case 'add': return Math.min(1, b + a);
    case 'screen': return 1 - (1 - b) * (1 - a);
    case 'multiply': return b * a;
    case 'difference': return Math.abs(b - a);
    case 'overlay': return b < 0.5 ? 2 * b * a : 1 - 2 * (1 - b) * (1 - a);
    default: return a;
  }
}

/** Gewichte der Modi je Phase (Höhepunkt grell/Add/Difference, Auflösung ruhig/Multiply). */
const MODE_WEIGHTS: Record<string, ReadonlyArray<readonly [BlendMode, number]>> = {
  build: [['screen', 3], ['overlay', 3], ['add', 1], ['multiply', 1]],
  trance: [['overlay', 3], ['screen', 2], ['difference', 2], ['multiply', 1], ['add', 1]],
  peak: [['add', 3], ['screen', 2], ['difference', 3], ['overlay', 2]],
  release: [['multiply', 3], ['overlay', 2], ['screen', 1]],
};
/** Wahrscheinlichkeit, dass eine Szene eine Geisterebene behält („nicht ständig"). */
const GHOST_CHANCE: Record<string, number> = { build: 0.35, trance: 0.45, peak: 0.6, release: 0.2 };
/** Spanne der Grunddeckkraft. */
const OPACITY_RANGE: Record<string, readonly [number, number]> = {
  build: [0.2, 0.45], trance: [0.25, 0.5], peak: [0.3, 0.6], release: [0.15, 0.35],
};
/** Obere Schranke der Deckkraft (Difference/Add bleiben unter Überstrahlung). */
export const MAX_GHOST_OPACITY = 0.7;
const RAMP_IN_S = 1.8;

export interface LayerPlan {
  ghost: boolean;
  mode: BlendMode;
  /** Grunddeckkraft der Geisterebene, 0..1. */
  opacity: number;
}

/** Geseedete Wahl je Szene und Phase. */
export function planLayer(seed: number, sceneKey: string, phaseId: string): LayerPlan {
  const rng = mulberry32(hashU32(seed, `layer|${sceneKey}|${phaseId}`));
  const chance = GHOST_CHANCE[phaseId] ?? 0.3;
  const range = OPACITY_RANGE[phaseId] ?? [0.2, 0.45];
  const ghost = rng() < chance;
  const mode = pickWeighted(MODE_WEIGHTS[phaseId] ?? MODE_WEIGHTS.trance, rng());
  const opacity = range[0] + (range[1] - range[0]) * rng();
  return { ghost, mode: ghost ? mode : 'normal', opacity };
}

export interface LayerFrame {
  mode: BlendMode;
  /** Deckkraft der oberen (vorherigen) Ebene über der aktuellen. */
  topOpacity: number;
  /** Die vorherige Ebene muss gezeichnet werden (Crossfade oder Geist). */
  needsPrevious: boolean;
}

/**
 * Pro Frame: Crossfade (`fade` < 1) → normal; danach die Geisterebene weich einblenden.
 * `lift` (0..1, z. B. Bass-Hüllkurve) hebt die Deckkraft leicht an, begrenzt auf `MAX_GHOST_OPACITY`.
 */
export function layerFrame(plan: LayerPlan, fade: number, sinceFadeS: number, lift: number, out: LayerFrame): LayerFrame {
  if (fade < 1) {
    out.mode = 'normal';
    out.topOpacity = clamp01(1 - fade);
    out.needsPrevious = true;
    return out;
  }
  if (!plan.ghost) {
    out.mode = 'normal';
    out.topOpacity = 0;
    out.needsPrevious = false;
    return out;
  }
  out.mode = plan.mode;
  out.topOpacity = Math.min(MAX_GHOST_OPACITY, plan.opacity * (0.85 + 0.3 * clamp01(lift))) * smoothstep(0, RAMP_IN_S, sinceFadeS);
  out.needsPrevious = true;
  return out;
}

export const createLayerFrame = (): LayerFrame => ({ mode: 'normal', topOpacity: 0, needsPrevious: false });
