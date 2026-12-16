/**
 * audioMONASTRY · VisualMONK – V8.6 Text-/Logo-Ebene (Künstler, Tracktitel, Logo)
 * ===============================================================================
 * Erscheint automatisch beim Trackstart und danach gelegentlich bei Abschnittswechseln (Phasenwechsel), nie ständig:
 * Mindestabstand zwischen zwei Einblendungen, geseedete Dauer, Inhalt und Ecke. Kein Strobe, kein Blinken: die
 * Deckkraft wird mit einer festen Höchstgeschwindigkeit (`MAX_SLEW_PER_S`) und weich ein-/ausgeblendet.
 * Der Controller ist rein (Zeit kommt als Parameter). Gezeichnet wird in ein 2D-Canvas, das nur bei Inhaltswechsel
 * (`revision`) neu auf die Textur geladen wird – nicht pro Frame.
 */
import { clamp01, hash01, mulberry32, hashU32, pickWeighted, smoothstep } from './visRng';

export interface TrackMeta {
  artist?: string;
  title?: string;
  /** Logo vorhanden (die Bilddatei lädt der Aufrufer). */
  hasLogo?: boolean;
}

export type TextContent = 'title' | 'artistTitle' | 'logo' | 'logoTitle';
/** 0 unten links, 1 unten rechts, 2 oben links, 3 oben rechts, 4 Mitte unten. */
export type TextAnchor = 0 | 1 | 2 | 3 | 4;

export interface TextFrame {
  /** 0..1 – bereits geglättet und in der Änderungsgeschwindigkeit begrenzt. */
  opacity: number;
  content: TextContent;
  anchor: TextAnchor;
  artist: string;
  title: string;
  hasLogo: boolean;
  /** Steigt bei jedem Inhaltswechsel; Textur nur dann neu zeichnen. */
  revision: number;
}

/** Höchste Änderung der Deckkraft pro Sekunde (≥ 1,5 s für eine volle Ein-/Ausblendung): kein Strobe. */
export const MAX_SLEW_PER_S = 0.65;
export const MAX_OPACITY = 0.92;
/** Mindestabstand zwischen zwei Einblendungen (Sekunden, ab Ende der vorigen). */
export const MIN_GAP_S = 30;
const SECTION_CHANCE = 0.5;
const INTRO_DELAY_S = 2;

export const sanitizeText = (value: unknown, max = 80): string =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';

export const createTextFrame = (): TextFrame => ({ opacity: 0, content: 'title', anchor: 0, artist: '', title: '', hasLogo: false, revision: 0 });

export class TextLayerController {
  private meta: Required<TrackMeta> = { artist: '', title: '', hasLogo: false };
  private visibleUntilS = -1;
  private showing = false;
  private nextAllowedS = 0;
  private introAtS = Number.POSITIVE_INFINITY;
  private lastS = -1;
  private opacity = 0;
  private shows = 0;
  readonly frame: TextFrame = createTextFrame();

  constructor(private readonly seed: number) {}

  /** Neuer Track: Metadaten setzen und eine Einblendung kurz nach Trackstart vormerken. */
  setTrack(meta: TrackMeta | null, timeS: number): void {
    this.meta = { artist: sanitizeText(meta?.artist), title: sanitizeText(meta?.title), hasLogo: !!meta?.hasLogo };
    const any = !!(this.meta.artist || this.meta.title || this.meta.hasLogo);
    this.introAtS = any ? timeS + INTRO_DELAY_S : Number.POSITIVE_INFINITY;
    this.showing = false;
    this.visibleUntilS = -1;
    this.nextAllowedS = timeS;
    this.shows = 0;
    this.frame.revision += 1;
    this.frame.artist = this.meta.artist;
    this.frame.title = this.meta.title;
    this.frame.hasLogo = this.meta.hasLogo;
  }

  /** Abschnittswechsel (Phasenwechsel) – löst gelegentlich eine Einblendung aus. */
  onSection(timeS: number): void {
    if (this.showing || timeS < this.nextAllowedS) return;
    if (!(this.meta.artist || this.meta.title || this.meta.hasLogo)) return;
    if (hash01(this.seed, `text-section|${this.shows}|${Math.floor(timeS)}`) < SECTION_CHANCE) this.start(timeS);
  }

  private start(timeS: number): void {
    const rng = mulberry32(hashU32(this.seed, `text|${this.shows}`));
    const options: Array<readonly [TextContent, number]> = [];
    if (this.meta.title) options.push(['title', 2]);
    if (this.meta.artist && this.meta.title) options.push(['artistTitle', 3]);
    if (this.meta.hasLogo) options.push(['logo', 1.5]);
    if (this.meta.hasLogo && this.meta.title) options.push(['logoTitle', 1]);
    if (options.length === 0) return;
    this.frame.content = pickWeighted(options, rng());
    this.frame.anchor = Math.floor(rng() * 5) as TextAnchor;
    this.frame.revision += 1;
    const duration = 6 + rng() * 4;
    this.showing = true;
    this.visibleUntilS = timeS + duration;
    this.shows += 1;
  }

  step(timeS: number): TextFrame {
    const dt = this.lastS < 0 ? 0 : Math.min(0.5, Math.max(0, timeS - this.lastS));
    this.lastS = timeS;
    if (!this.showing && timeS >= this.introAtS) {
      this.introAtS = Number.POSITIVE_INFINITY;
      this.start(timeS);
    }
    if (this.showing && timeS >= this.visibleUntilS) {
      this.showing = false;
      this.nextAllowedS = timeS + MIN_GAP_S;
    }
    const target = this.showing ? MAX_OPACITY : 0;
    const maxStep = MAX_SLEW_PER_S * dt;
    const delta = target - this.opacity;
    this.opacity += Math.abs(delta) <= maxStep ? delta : Math.sign(delta) * maxStep;
    // Weiche Kurve über der linear begrenzten Bewegung (Ableitung nie größer als 1,5 × Begrenzung).
    this.frame.opacity = MAX_OPACITY * smoothstep(0, MAX_OPACITY, clamp01(this.opacity));
    return this.frame;
  }
}

export interface TextBox {
  lines: string[];
  fontPx: number;
  x: number;
  y: number;
  align: 'left' | 'right' | 'center';
  logoBox: { x: number; y: number; w: number; h: number } | null;
}

/** Layout in Pixeln für eine Zeichenfläche; rein, damit testbar. */
export function layoutText(frame: TextFrame, width: number, height: number): TextBox {
  const margin = Math.round(Math.min(width, height) * 0.06);
  const fontPx = Math.max(14, Math.round(height * 0.05));
  const lines: string[] = [];
  const withText = frame.content !== 'logo';
  if (withText) {
    if (frame.content === 'artistTitle' && frame.artist) lines.push(frame.artist);
    if (frame.title) lines.push(frame.title);
    if (lines.length === 0 && frame.artist) lines.push(frame.artist);
  }
  const wantsLogo = (frame.content === 'logo' || frame.content === 'logoTitle') && frame.hasLogo;
  const logoH = wantsLogo ? Math.round(height * 0.09) : 0;
  const blockH = lines.length * Math.round(fontPx * 1.25) + (logoH ? logoH + Math.round(fontPx * 0.4) : 0);
  const right = frame.anchor === 1 || frame.anchor === 3;
  const top = frame.anchor === 2 || frame.anchor === 3;
  const center = frame.anchor === 4;
  const x = center ? Math.round(width / 2) : right ? width - margin : margin;
  const y = top ? margin : height - margin - blockH;
  return {
    lines,
    fontPx,
    x,
    y,
    align: center ? 'center' : right ? 'right' : 'left',
    logoBox: logoH ? { x: center ? Math.round(width / 2 - logoH) : right ? width - margin - logoH * 2 : margin, y, w: logoH * 2, h: logoH } : null,
  };
}
