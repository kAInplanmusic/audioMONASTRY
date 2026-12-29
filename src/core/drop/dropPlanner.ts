/**
 * dropMONK – regelbasierte Vorschläge (ohne KI, gleicher Startwert = gleiche Vorschläge).
 *
 * Grundlage ist nur, was gerade auf dem Pult läuft: Titel, Stelle, Tempo, Tonart und Energie
 * des Abschnitts (gespeicherte Analyse, für alle Nutzer dieselbe).
 */
import { createSeededRandom } from '../../utils/random';
import { camelotFromAnalysis, camelotToKeyName, keyCompatibility, parseCamelot, transposeCamelot } from '../mixer/deckKey';
import { SPLIT_STYLES, type DeskNow, type DeskNowTitle, type DropPlan, type PadCurve, type PadSound, type SplitStyle } from '../session/djHandoff';
import type { DropProfile } from './types/DropProfile';
import { nextPhrase, OVERLAY_PICKUP_BARS, tempoRatio, type Grid } from './dropRender';

/** Was die Planung aus der gespeicherten Analyse braucht. */
export interface TrackFacts { bpm: number; bpmConfidence?: number; key?: string; camelot?: string; duration: number; beats?: number[]; peaks?: number[] }
export interface DropDraft { title: string; detail: string; plan: DropPlan }
export interface DropSource { url: string; name: string }

/** Vorlauf bis zum Einsatz: so viel Zeit bleibt dem Pult mindestens zum Rechnen (s, Titelzeit). */
export const DROP_LEAD_S = 3;

export const roughGrid = (f: TrackFacts): Grid | null =>
  (f.bpm > 0 && f.bpmConfidence !== 0 ? { bpm: f.bpm, first: f.beats?.[0] ?? 0 } : null);

/** Stelle eines Titels zum Zeitpunkt `now` (ms, Serveruhr des Pultstands). */
export const positionAt = (desk: Pick<DeskNow, 'at'>, t: DeskNowTitle, now: number): number =>
  t.position + (t.playing ? (Math.max(0, now - desk.at) / 1000) * t.rate : 0);

/** Mittlere Wellenform-Energie (0..1) zwischen zwei Stellen, gemessen am lautesten Teil. */
function energyBetween(f: TrackFacts, from: number, to: number): number {
  const peaks = f.peaks ?? [];
  if (!peaks.length || !(f.duration > 0)) return 0.5;
  const a = Math.max(0, Math.floor((from / f.duration) * peaks.length)), b = Math.max(a + 1, Math.ceil((to / f.duration) * peaks.length));
  const part = peaks.slice(a, b);
  const top = [...peaks].sort((x, y) => y - x)[Math.floor(peaks.length * 0.05)] || 1;
  return part.length ? Math.min(1, part.reduce((s, v) => s + v, 0) / part.length / top) : 0;
}

/** Kleinste Verschiebung (höchstens zwei Halbtöne), mit der beide Tonarten passen; `null` = passt nicht. */
export function keyShift(target: TrackFacts, source: TrackFacts): number | null {
  const a = camelotFromAnalysis(target), b = parseCamelot(camelotFromAnalysis(source));
  if (!a || !b) return 0;
  for (const s of [0, -1, 1, -2, 2]) {
    const k = transposeCamelot(b, s);
    if (keyCompatibility(a, `${k.num}${k.minor ? 'A' : 'B'}`) !== 'clash') return s;
  }
  return null;
}

/** Grundton in Basslage (41–78 Hz); ohne Tonart A. */
export function rootHz(f: TrackFacts): number {
  const k = parseCamelot(camelotFromAnalysis(f));
  const n = k ? ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'].indexOf(camelotToKeyName(k).replace(/m$/, '')) : 9;
  const hz = 32.703 * 2 ** (n / 12);
  return hz < 41 ? hz * 2 : hz;
}

/** Einstieg der Spur: Taktgruppen-Anfang des lautesten Abschnitts, mit dem Startwert unter den besten dreien gewählt. */
export function sourceEntry(f: TrackFacts, grid: Grid, bars: number, seed: number): number {
  const phrase = (16 * 60) / grid.bpm, length = (bars * 4 * 60) / grid.bpm;
  const spots: { at: number; energy: number }[] = [];
  for (let at = grid.first; at + length <= f.duration && spots.length < 400; at += phrase) spots.push({ at, energy: energyBetween(f, at, at + length) });
  if (!spots.length) return Math.max(0, grid.first);
  spots.sort((x, y) => y.energy - x.energy || x.at - y.at);
  return spots[seed % Math.min(3, spots.length)].at;
}

const STYLE_NAME: Record<SplitStyle, string> = { riser: 'Aufbau-Drop', stutter: 'Stotter-Drop', halftime: 'Halftime-Drop', break: 'Breakbeat-Drop' };
const takte = (n: number) => `${n} ${n === 1 ? 'Takt' : 'Takte'}`;
/** Gesamtlänge eines Plans in Takten des Titels. */
export function planBars(plan: DropPlan): number {
  if (plan.kind === 'overlay') return plan.bars + OVERLAY_PICKUP_BARS;
  if (plan.kind === 'split') return plan.buildBars + plan.dropBars;
  return plan.kind === 'crossfade' ? plan.bars : plan.sound.bars;
}

/**
 * Mehrere verschiedene Vorschläge für den laufenden Titel. `library` sind weitere Spuren
 * (Stems, Vocals, Loops), die auf das Lied fallen dürfen. Läuft nichts, kommt nichts.
 */
export function proposeDrops(o: { desk: DeskNow | null; now: number; facts: (url: string) => TrackFacts | null; library?: DropSource[]; seed: number; count?: number }): DropDraft[] {
  const { desk, facts } = o, count = o.count ?? 4, random = createSeededRandom(o.seed), out: DropDraft[] = [];
  if (!desk) return out;
  const seed = () => Math.floor(random() * 0xffffffff);
  const live = desk.titles.filter((t) => t.playing).flatMap((title) => {
    const f = facts(title.url), grid = f && roughGrid(f);
    if (!f || !grid) return [];
    const position = positionAt(desk, title, o.now), start = nextPhrase(grid, position, DROP_LEAD_S), bar = 240 / grid.bpm;
    // Nach dem Drop soll das Lied noch weiterlaufen.
    return [{ title, f, grid, position, room: Math.floor((f.duration - start) / bar) - 1, energy: energyBetween(f, position, position + 8 * bar) }];
  }).filter((t) => t.room >= 4);
  if (!live.length) return out;
  // Art 1: Spuren vom Pult zuerst, dann aus der Bibliothek; harmonisch Passendes gewinnt.
  const overlays = live.flatMap((t) => [...desk.titles, ...(o.library ?? [])].flatMap((source, order) => {
    const f = source.url === t.title.url ? null : facts(source.url), grid = f && roughGrid(f), shift = f && keyShift(t.f, f);
    if (!f || !grid || shift === null) return [];
    const ratio = tempoRatio(t.grid.bpm, grid.bpm);
    return ratio < 0.8 || ratio > 1.25 ? [] : [{ t, source, shift, cost: Math.abs(Math.log2(ratio)) * 6 + Math.abs(shift) + (order < desk.titles.length ? 0 : 1) + random() * 0.5 }];
  })).sort((a, b) => a.cost - b.cost);
  const used = new Set<string>();
  for (const { t, source, shift } of overlays) {
    const key = `${t.title.channel}|${source.url}`;
    if (out.length >= Math.floor(count / 2) || used.has(key)) continue;
    used.add(key);
    const bars = [16, 8, 4].find((b) => b + OVERLAY_PICKUP_BARS <= t.room && (b < 16 || t.energy < 0.5)) ?? 0;
    if (!bars) continue;
    out.push({
      title: `${source.name} auf ${t.title.name}`,
      detail: `${takte(bars)} · Tempo ${Math.round(t.grid.bpm)}${shift ? ` · ${shift > 0 ? '+' : ''}${shift} ${Math.abs(shift) > 1 ? 'Halbtöne' : 'Halbton'}` : ''}`,
      plan: { kind: 'overlay', seed: seed(), bars, target: { channel: t.title.channel, url: t.title.url, name: t.title.name }, source: { url: source.url, name: source.name } },
    });
  }
  // Art 2: das Lied teilen. Laute Stelle → langer Aufbau, ruhige Stelle → kurzer Aufbau, langer Drop.
  const styles = [...SPLIT_STYLES].map((style) => ({ style, order: random() })).sort((a, b) => a.order - b.order);
  for (let i = 0; out.length < count && i < styles.length; i++) {
    const t = live[i % live.length], { style } = styles[i];
    const wish = t.energy > 0.6 ? [8, 8] : t.energy > 0.3 ? [4, 8] : [2, 8];
    if (i % 2) wish[1] = 4;
    const [buildBars, dropBars] = wish[0] + wish[1] <= t.room ? wish : [2, 2];
    out.push({
      title: `${STYLE_NAME[style]} in ${t.title.name}`,
      detail: `${takte(buildBars)} Aufbau · ${takte(dropBars)} Drop · Tempo ${Math.round(t.grid.bpm)}`,
      plan: { kind: 'split', seed: seed(), style, buildBars, dropBars, target: { channel: t.title.channel, url: t.title.url, name: t.title.name } },
    });
  }
  return out;
}

const CURVE_OF: Record<string, PadCurve['kind']> = { cutoff: 'cutoff', resonance: 'cutoff', mix: 'space', size: 'space', feedback: 'space', drive: 'drive', density: 'density', cymbal_level: 'density', bass_gain: 'level', channel_fade: 'level', makeup: 'level' };

/** Drop-Profil als eigener Klang: die Verläufe formen das Pad selbst, nicht fremde Plugins. */
export function padSoundOf(profile: DropProfile, bpm: number, url?: string): PadSound {
  const seq = profile.parameterSequence ?? [];
  const total = Math.max(profile.dropDuration || 0, ...seq.map((p) => (p.delay ?? 0) + p.duration), 1);
  const unit = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const curves = seq.flatMap((p): PadCurve[] => {
    const kind = CURVE_OF[p.parameterId], start = unit((p.delay ?? 0) / total);
    return kind ? [{ kind, shape: p.curve, from: unit(p.startValue), to: unit(p.endValue), start, end: Math.max(start, unit(((p.delay ?? 0) + p.duration) / total)) }] : [];
  }).slice(0, 12);
  const bars = total / (240_000 / bpm);
  return { name: profile.name, category: profile.category, curves, bars: [1, 2, 4, 8].reduce((best, b) => (Math.abs(b - bars) < Math.abs(best - bars) ? b : best), 1), ...(url ? { url } : {}) };
}
