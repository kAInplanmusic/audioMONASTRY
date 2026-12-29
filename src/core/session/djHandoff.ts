/**
 * „Für den DJ“ (Betreiber 2026-12-29): ein gemeinsamer Übergabeweg für Drops (dropMONK)
 * und erzeugtes Audio (voiceMONK, songMONK). Die Liste gehört dem Server
 * (`server/djHandoff.ts`); hier stehen nur Typen und Prüfungen für beide Seiten.
 * Audio steht nie in der Liste, nur seine Server-Adresse.
 */

export type HandoffOrigin = 'drop' | 'voice' | 'song';
export type HandoffStatus = 'open' | 'approved' | 'rejected' | 'expired' | 'withdrawn';

/** Titel auf einem Pultkanal (0..7). */
export interface DeskTitleRef { channel: number; url: string; name: string }
/** Was gerade auf dem Pult liegt; schreibt nur der Mixer-Halter. */
export interface DeskNowTitle extends DeskTitleRef {
  playing: boolean;
  /** Stelle im Titel (s) zum Serverzeitpunkt `at` (ms) und Abspielrate. */
  position: number;
  rate: number;
}
export interface DeskNow { by: string; at: number; bpm: number; titles: DeskNowTitle[] }

export const SPLIT_STYLES = ['riser', 'stutter', 'halftime', 'break'] as const;
export type SplitStyle = (typeof SPLIT_STYLES)[number];
export const PAD_CURVE_KINDS = ['cutoff', 'space', 'drive', 'density', 'level'] as const;
export type PadCurveKind = (typeof PAD_CURVE_KINDS)[number];
export const PAD_CURVE_SHAPES = ['linear', 'exponential', 'logarithmic', 's-curve', 'stepped'] as const;
export type PadCurveShape = (typeof PAD_CURVE_SHAPES)[number];
/** Verlauf eines Klangparameters über die Pad-Länge (alles 0..1). */
export interface PadCurve { kind: PadCurveKind; shape: PadCurveShape; from: number; to: number; start: number; end: number }
export interface PadSound {
  name: string;
  category: 'buildup' | 'breakdown' | 'transition' | 'fill' | 'custom';
  curves: PadCurve[];
  bars: number;
  /** Fertiges Audio (KI-Drop, Bibliothek) statt des gerechneten Klangs. */
  url?: string;
}

export type DropPlan =
  /** Vorhandene Spur auf ein anderes Lied setzen. */
  | { kind: 'overlay'; seed: number; bars: number; target: DeskTitleRef; source: { url: string; name: string } }
  /** Laufendes Lied teilen: Aufbau über `buildBars`, dann `dropBars` Drop statt des Lieds. */
  | { kind: 'split'; seed: number; style: SplitStyle; buildBars: number; dropBars: number; target: DeskTitleRef }
  /** Einzelner Pad-Klang auf dem Drop-Kanal. `pitch` in Halbtönen, `level`/`length` 0..1. */
  | { kind: 'pad'; seed: number; bpm: number; sound: PadSound; pitch: number; level: number; length: number; loop: boolean; quantizeBeats: number }
  /** Überblendung zwischen zwei Pultkanälen (am Pult des DJ). */
  | { kind: 'crossfade'; from: DeskTitleRef; to: DeskTitleRef; bars: number };

export interface HandoffAudio { url: string; name: string; seconds: number; sampleId?: string }

export interface HandoffEntry {
  id: string;
  origin: HandoffOrigin;
  title: string;
  detail: string;
  by: string;
  at: number;
  status: HandoffStatus;
  /** Warum abgelaufen/zurückgezogen (Anzeige). */
  reason?: string;
  decidedAt?: number;
  plan?: DropPlan;
  audio?: HandoffAudio;
}
export interface HandoffState { entries: HandoffEntry[]; desk: DeskNow | null }

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const num = (v: unknown, lo: number, hi: number): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
const int = (v: unknown, lo: number, hi: number): number | null => (Number.isInteger(v) ? num(v, lo, hi) : null);
/** Freitext für die Anzeige: ohne Steuerzeichen, begrenzt. */
export const handoffText = (v: unknown, max: number): string =>
  (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');

/** Nur Adressen auf dem Server bzw. in der Ablage – nie `blob:`/`data:` eines Geräts. */
export function isServerAudioUrl(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 2048 && !/[\s\\]/.test(v) && (/^\/(?!\/)/.test(v) || /^https?:\/\/[^/]+\//.test(v));
}

export function sanitizeTitleRef(v: unknown): DeskTitleRef | null {
  const r = rec(v), channel = int(r.channel, 0, 7);
  return channel === null || !isServerAudioUrl(r.url) ? null : { channel, url: r.url, name: handoffText(r.name, 120) || 'Titel' };
}

export function sanitizeDeskNow(v: unknown): Omit<DeskNow, 'by' | 'at'> | null {
  const r = rec(v);
  if (!Array.isArray(r.titles)) return null;
  const titles: DeskNowTitle[] = [];
  for (const raw of r.titles.slice(0, 8)) {
    const ref = sanitizeTitleRef(raw), t = rec(raw);
    if (!ref || titles.some((x) => x.channel === ref.channel)) continue;
    titles.push({ ...ref, playing: t.playing === true, position: num(t.position, 0, 86_400) ?? 0, rate: num(t.rate, 0.25, 4) ?? 1 });
  }
  return { bpm: num(r.bpm, 30, 300) ?? 120, titles };
}

function sanitizePadSound(v: unknown): PadSound | null {
  const r = rec(v);
  const category = (['buildup', 'breakdown', 'transition', 'fill', 'custom'] as const).find((c) => c === r.category);
  const bars = num(r.bars, 0.25, 16);
  if (!category || bars === null || (r.url !== undefined && !isServerAudioUrl(r.url))) return null;
  const curves: PadCurve[] = [];
  for (const raw of Array.isArray(r.curves) ? r.curves.slice(0, 12) : []) {
    const c = rec(raw), kind = PAD_CURVE_KINDS.find((k) => k === c.kind), shape = PAD_CURVE_SHAPES.find((k) => k === c.shape);
    const [from, to, start, end] = [num(c.from, 0, 1), num(c.to, 0, 1), num(c.start, 0, 1), num(c.end, 0, 1)];
    if (!kind || !shape || from === null || to === null || start === null || end === null || end < start) return null;
    curves.push({ kind, shape, from, to, start, end });
  }
  return { name: handoffText(r.name, 80) || 'Pad', category, curves, bars, ...(r.url ? { url: r.url as string } : {}) };
}

/** Plan aus fremder Hand prüfen: nur bekannte Felder in festen Grenzen, sonst `null`. */
export function sanitizeDropPlan(v: unknown): DropPlan | null {
  const r = rec(v);
  const seed = int(r.seed, 0, 0xffffffff);
  if (r.kind === 'crossfade') {
    const from = sanitizeTitleRef(r.from), to = sanitizeTitleRef(r.to), bars = int(r.bars, 1, 32);
    return !from || !to || bars === null || from.channel === to.channel ? null : { kind: 'crossfade', from, to, bars };
  }
  if (seed === null) return null;
  if (r.kind === 'pad') {
    const sound = sanitizePadSound(r.sound), bpm = num(r.bpm, 30, 300);
    const pitch = num(r.pitch, -12, 12), level = num(r.level, 0, 1), length = num(r.length, 0, 1), quantizeBeats = num(r.quantizeBeats, 0, 16);
    if (!sound || bpm === null || pitch === null || level === null || length === null || quantizeBeats === null) return null;
    return { kind: 'pad', seed, bpm, sound, pitch, level, length, loop: r.loop === true, quantizeBeats };
  }
  const target = sanitizeTitleRef(r.target);
  if (!target) return null;
  if (r.kind === 'overlay') {
    const source = rec(r.source), bars = int(r.bars, 1, 32);
    if (bars === null || !isServerAudioUrl(source.url) || source.url === target.url) return null;
    return { kind: 'overlay', seed, bars, target, source: { url: source.url, name: handoffText(source.name, 120) || 'Spur' } };
  }
  if (r.kind === 'split') {
    const style = SPLIT_STYLES.find((s) => s === r.style), buildBars = int(r.buildBars, 0, 16), dropBars = int(r.dropBars, 1, 16);
    return !style || buildBars === null || dropBars === null ? null : { kind: 'split', seed, style, buildBars, dropBars, target };
  }
  return null;
}

export function sanitizeHandoffAudio(v: unknown): HandoffAudio | null {
  const r = rec(v), seconds = num(r.seconds, 0.1, 7200);
  if (seconds === null || !isServerAudioUrl(r.url)) return null;
  const sampleId = handoffText(r.sampleId, 200);
  return { url: r.url, name: handoffText(r.name, 120) || 'Aufnahme', seconds, ...(sampleId ? { sampleId } : {}) };
}

/** Pultkanäle, von denen der Plan lebt (Vorlage liegt dort noch?). Die Spur einer Überlagerung darf aus der Bibliothek kommen. */
export function planTitles(plan: DropPlan): DeskTitleRef[] {
  if (plan.kind === 'crossfade') return [plan.from, plan.to];
  return plan.kind === 'pad' ? [] : [plan.target];
}
