/**
 * audioMONASTRY · VisualMONK – automatischer Regisseur V8 (ein gemeinsamer Kern für Browser und Pod)
 * ==================================================================================================
 * Fasst die sechs V8-Bausteine zusammen. Es gibt keine Eingabe und keine Bedienung: alles folgt der Musik
 * und dem Seed des Tracks.
 *   1 Parameter-Modulation je Effekt   (`visModulation.ts`)
 *   2 Mischmodi/Deckkraft der Ebenen   (`layerBlend.ts`)
 *   3 Phasenerkennung + Phasen-Makros  (`phaseDetector.ts`, `visPhases.ts`)
 *   4 Beat-Repeat/Freeze/Stutter, Clip-Tempo (`clipRepeat.ts`)
 *   5 Farbpalette aus Tonart/Cover     (`visPalette.ts`)
 *   6 Text-/Logo-Ebene                 (`textLayer.ts`)
 * Zustand und Ergebnisobjekt werden wiederverwendet (keine Allokation pro Frame im heißen Pfad); nichts davon
 * läuft auf dem Audio-Thread.
 */
import type { EffectPick } from './effects/registry';
import { ClipRepeat, createClipAction, type ClipAction } from './clipRepeat';
import { createLayerFrame, layerFrame, planLayer, type LayerFrame, type LayerPlan } from './layerBlend';
import { PhaseDetector } from './phaseDetector';
import { applyPalette, averageRgb, derivePalette, type DerivedPalette } from './visPalette';
import { ModulatorBank } from './visModulation';
import { TextLayerController, type TextFrame, type TrackMeta } from './textLayer';
import { phaseById, PHASES, type VisPhase } from './visPhases';
import { presetById } from './visualPresets';
import type { AudioFeatures, VisualPreset } from './types';
import { clamp01 } from './visRng';

export interface AutopilotTrack extends TrackMeta {
  /** Tonart als Camelot („8A") oder Name („Am"), z. B. aus der mixerMONK-Analyse. */
  key?: string;
  /** RGBA-Pixel eines kleinen Cover-/Bildausschnitts (Durchschnittsfarbe → Palette, wenn keine Tonart). */
  coverPixels?: ArrayLike<number>;
}

export interface AutopilotScene {
  index: number;
  kind: 'image' | 'clip' | undefined;
  /** Überblendfortschritt 0..1 (1 = voll sichtbar). */
  fade: number;
  /** Sekunden seit Szenenbeginn und Überblenddauer. */
  elapsedS: number;
  fadeS: number;
  /** Position des aktuellen Videos in Sekunden (nur Clips). */
  clipPosS: number;
}

export interface AutoFrame {
  phase: VisPhase;
  phaseChanged: boolean;
  preset: VisualPreset;
  layer: LayerFrame;
  clip: ClipAction;
  text: TextFrame;
  /** Farben der Effektkette (4). */
  palette: ReadonlyArray<readonly [number, number, number]>;
}

export class VisualAutopilot {
  private readonly detector = new PhaseDetector();
  private readonly bank: ModulatorBank;
  private readonly clipRepeat: ClipRepeat;
  private readonly textLayer: TextLayerController;
  private palette: DerivedPalette | null = null;
  private paletteKey = '';
  private derivedPreset: VisualPreset | null = null;
  private derivedFrom: VisualPreset | null = null;
  private layerKey = '';
  private layerPlan: LayerPlan = { ghost: false, mode: 'normal', opacity: 0 };
  private lastS = -1;
  private dt = 0;
  private lift = 0;
  private phase: VisPhase = PHASES[1];
  private sceneKey = '0';
  private readonly layer = createLayerFrame();
  private readonly clip = createClipAction();
  readonly frame: AutoFrame;

  constructor(readonly seed: number) {
    this.bank = new ModulatorBank(seed);
    this.clipRepeat = new ClipRepeat(seed);
    this.textLayer = new TextLayerController(seed);
    this.frame = {
      phase: this.phase,
      phaseChanged: false,
      preset: presetById(''),
      layer: this.layer,
      clip: this.clip,
      text: this.textLayer.frame,
      palette: presetById('').palette.colors,
    };
  }

  /** Trackdaten (Künstler, Titel, Tonart, Cover) – wird bei jedem neuen Track einmal gesetzt, nicht pro Frame. */
  setTrack(track: AutopilotTrack | null, timeS: number): void {
    const cover = track?.coverPixels ? averageRgb(track.coverPixels, 7) : null;
    this.palette = derivePalette({ seed: this.seed, key: track?.key, cover });
    this.paletteKey = `${track?.key ?? ''}|${cover ? cover.join(',') : ''}`;
    this.derivedPreset = null;
    this.textLayer.setTrack(track, timeS);
  }

  /** Der Phasenmakro-Eintrag der aktuell erkannten Phase. */
  get currentPhase(): VisPhase {
    return this.phase;
  }

  /** Ein Regie-Schritt je Frame. `basePreset` = Preset ohne Palette (Vorgabe oder Phasen-Preset). */
  step(f: AudioFeatures, timeS: number, scene: AutopilotScene, basePreset: VisualPreset | null): AutoFrame {
    const out = this.frame;
    this.dt = this.lastS < 0 ? 0 : Math.min(0.25, Math.max(0, timeS - this.lastS));
    this.lastS = timeS;

    const detected = this.detector.step(f, timeS);
    this.phase = phaseById(detected.phaseId) ?? this.phase;
    out.phase = this.phase;
    out.phaseChanged = detected.changed;
    if (detected.changed) this.textLayer.onSection(timeS);
    this.bank.begin(f, timeS);

    this.sceneKey = `${scene.index}|${this.phase.id}`;

    // Palette in das Preset einarbeiten – nur, wenn sich das Basis-Preset geändert hat.
    const base = basePreset ?? presetById(this.phase.presetId);
    if (this.derivedFrom !== base || !this.derivedPreset) {
      this.derivedFrom = base;
      this.derivedPreset = applyPalette(base, this.palette);
      out.palette = this.derivedPreset.palette.colors.slice(0, 4) as ReadonlyArray<readonly [number, number, number]>;
    }
    out.preset = this.derivedPreset;

    // Ebenen: neue Wahl je Szene/Phase (geseedet).
    const key = `${scene.index}|${this.phase.id}`;
    if (key !== this.layerKey) {
      this.layerKey = key;
      this.layerPlan = planLayer(this.seed, key, this.phase.id);
    }
    this.lift = this.lift + (clamp01(f.bass) - this.lift) * (1 - Math.exp(-this.dt / 0.25));
    const sinceFade = Math.max(0, scene.elapsedS - scene.fadeS);
    layerFrame(this.layerPlan, scene.fade, sinceFade, this.lift, this.layer);

    // Clip: Tempo und Beat-Repeat nur für Videos.
    if (scene.kind === 'clip') {
      this.clipRepeat.step(f, timeS, this.phase.id, key, scene.clipPosS, this.clip);
    } else {
      this.clip.mode = 'play';
      this.clip.rate = 1;
      this.clip.seekTo = Number.NaN;
      this.clip.pause = false;
    }

    this.textLayer.step(timeS);
    return out;
  }

  /** Stärken der gewählten Effekte nach Hüllkurve/LFO modulieren (in-place; die Picks gehören dem Aufrufer). */
  modulate(picks: EffectPick[], f: AudioFeatures): EffectPick[] {
    for (const pick of picks) {
      this.bank.plan(pick.id, this.phase.id, this.sceneKey);
      const m = this.bank.amount(pick.id, f, this.dt);
      pick.amount = Math.max(0.1, Math.min(1, 0.4 * pick.amount + 0.6 * m));
    }
    return picks;
  }

  /** Schlüssel der Szene+Phase (für den Effekt-Regisseur: neue Wahl bei Phasenwechsel). */
  get directorKey(): string {
    return this.sceneKey;
  }

  get paletteSource(): 'key' | 'cover' | null {
    return this.palette?.source ?? null;
  }

  get trackKey(): string {
    return this.paletteKey;
  }
}
