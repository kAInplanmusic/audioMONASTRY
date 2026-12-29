/**
 * audioMONASTRY · VisualMONK – laufende Regie (ohne Modell lauffähig)
 * ===================================================================
 * Entscheidet je Musikabschnitt bzw. alle 16 Takte über den Look (Preset, Effekte, Szenen-Energie, Überblendung,
 * Standzeit). Grundlinie sind die Regeln aus `visAgent.ts`; Vorschläge eines Modells (`propose`) und Wünsche des
 * Mixer-Halters (`override`, `request`) laufen durch dieselbe Stelle.
 *
 * Zusagen:
 *  - Regie-Wechsel nur an einer Taktgrenze (Höchstwartezeit `MAX_WAIT_MS`) und mit `MIN_CHANGE_MS` Abstand,
 *  - Szenenwechsel nie dichter als `MIN_CUT_MS` (weit unter 3 Bildwechseln je Sekunde),
 *  - von Hand gesetzte Felder bleiben `HOLD_MS` unangetastet,
 *  - bei Stille ändert sich nichts.
 * Rein und deterministisch (Seed), läuft im Bildtakt der Vorschau: keine Zeitgeber, kein Netz, kein Audio.
 */
import { effectById, EFFECT_IDS, EFFECTS } from './effects/registry';
import type { ShowScene, ShowState } from './showOrchestrator';
import type { AudioFeatures } from './types';
import { barPosition, createBarClock } from './visModulation';
import { ruleDecision, type CatalogSummary, type Decision, type MusicState, type Section, type VisualLook } from './visAgent';
import { VISUAL_PRESETS } from './visualPresets';

export const HOLD_MS = 60_000;
export const MIN_CHANGE_MS = 4_000;
export const MAX_WAIT_MS = 4_000;
export const MIN_CUT_MS = 2_000;
/** Neue Entscheidung ohne Abschnittswechsel nach so vielen Takten (eine Phrase). */
export const PHRASE_BARS = 16;
/** Ersatz-Taktlänge, solange kein Tempo bekannt ist. */
const FALLBACK_BAR_S = 2;
const SILENCE = 0.02;
const SETTLE_MS = 2_000;

const PHASE_SECTION: Readonly<Record<string, Section>> = { build: 'build', peak: 'drop', release: 'break', trance: 'unknown' };

/** Stile je Abschnitt; `melody` gilt, wenn eine klare Melodie erkannt ist. */
const STYLES: Readonly<Record<Section, { plain: readonly string[]; melody: readonly string[] }>> = {
  intro: { plain: ['gradient', 'starfield', 'noir'], melody: ['gradient', 'liquid', 'starfield'] },
  build: { plain: ['neongrid', 'geometry', 'wireframe'], melody: ['starfield', 'geometry', 'plasma'] },
  drop: { plain: ['inferno', 'particles', 'psy'], melody: ['fractal', 'psy', 'particles'] },
  break: { plain: ['noir', 'gradient', 'starfield'], melody: ['liquid', 'plasma', 'gradient'] },
  outro: { plain: ['gradient', 'noir'], melody: ['liquid', 'gradient'] },
  unknown: { plain: ['neongrid', 'fractal', 'wireframe'], melody: ['plasma', 'fractal', 'liquid'] },
};

/** Springen im Shader mit 8 bis 18 Hz: für die Regie gesperrt (höchstens 3 Bildsprünge je Sekunde), auch auf Vorschlag. */
export const FLICKER_EFFECTS: readonly string[] = ['glitch', 'twitch'];

/** Effekte je Energieband. */
const EFFECT_POOL = {
  ruhig: ['bloom', 'echo', 'cornertint', 'huerotate', 'noise', 'distort'],
  mittel: ['huerotate', 'distort', 'echo', 'halftone', 'edge', 'mirrorquad', 'bloom'],
  hart: ['kaleido', 'rgbsplit', 'triangulate', 'hexpixel', 'feedback', 'cloner', 'edge', 'voronoi'],
} as const;

/** Was ein Bild der Show von der Regie braucht. */
export interface ShowDirection {
  look: VisualLook;
  /** Jetzt (auf der Taktgrenze) zu einer passenden Szene wechseln. */
  cut: boolean;
}

export type LookSource = 'rules' | 'model' | 'manual' | 'text';

interface Pending { look: Partial<VisualLook>; source: LookSource; cut: boolean; sinceMs: number }

function hash(seed: number, text: string): number {
  let h = (seed ^ 0x811c9dc5) >>> 0;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  return (h ^ (h >>> 13)) >>> 0;
}

export function catalogOf(scenes: readonly ShowScene[]): CatalogSummary {
  const moods: NonNullable<CatalogSummary['moods']> = {};
  const energies: NonNullable<CatalogSummary['energies']> = {};
  for (const s of scenes) {
    if (s.mood) moods[s.mood] = (moods[s.mood] ?? 0) + 1;
    if (s.energy) energies[s.energy] = (energies[s.energy] ?? 0) + 1;
  }
  return { moods, energies, presetIds: VISUAL_PRESETS.map((p) => p.id) };
}

export class VisDirection {
  /** Aktuell gültiger Look. */
  look: VisualLook;
  source: LookSource = 'rules';
  /** Steigt bei jeder Look-Änderung (billiger Vergleich je Bild). */
  revision = 0;
  /** Musiklage, laufend fortgeschrieben (für Anfragen an ein Modell). */
  readonly music: MusicState & { melody: number } = { bpm: 0, energy: 0, section: 'intro', sectionIndex: 0, melody: 0 };
  catalog: CatalogSummary;

  private readonly holds = new Map<keyof VisualLook, number>();
  private readonly clock = createBarClock();
  private pending: Pending | null = null;
  private phaseId = '';
  private lastMs = -1;
  private startedMs = 0;
  private lastBar = Number.NaN;
  private bars = 0;
  private decidedAtBar = -Infinity;
  private changedAtMs = -Infinity;
  private decisions = 0;
  private lastEffects = '';
  /** Ein Modellvorschlag gilt bis zum nächsten Abschnitt, höchstens zwei Phrasen; so lange schweigen die Regeln. */
  private modelUntilBar = -Infinity;
  private cutNow = false;

  constructor(private readonly seed: number, options: { presetId?: string; catalog?: CatalogSummary } = {}) {
    this.catalog = options.catalog ?? catalogOf([]);
    this.look = { effects: [{ id: 'distort', amount: 0.4 }, { id: 'bloom', amount: 0.4 }], maxEffects: 2, presetId: options.presetId ?? null, mood: null, energy: null, fadeS: 1.5, minDwellS: 7 };
  }

  /** Ein Bild. Gibt `true` zurück, wenn sich der Look geändert hat. */
  observe(f: AudioFeatures, phaseId: string, nowMs: number): boolean {
    this.cutNow = false;
    const dtS = this.lastMs < 0 ? 0 : Math.min(0.5, Math.max(0, (nowMs - this.lastMs) / 1000));
    const first = this.lastMs < 0;
    if (first) this.startedMs = nowMs;
    this.lastMs = nowMs;
    const m = this.music;
    const energy = Number.isFinite(f.energy) ? Math.min(1, Math.max(0, f.energy)) : 0;
    const k = first ? 1 : 1 - Math.exp(-dtS / 2);
    m.energy += (energy - m.energy) * k;
    m.melody += (Math.min(1, Math.max(0, f.melodyStrength ?? 0)) - m.melody) * k;
    m.bpm = f.bpm > 0 ? f.bpm : 0;

    const bar = Math.floor(m.bpm > 0 || f.barPhase !== undefined ? barPosition(this.clock, f, nowMs / 1000) : nowMs / 1000 / FALLBACK_BAR_S);
    const boundary = bar !== this.lastBar;
    if (boundary && !Number.isNaN(this.lastBar)) this.bars += 1;
    this.lastBar = bar;

    const silent = m.energy < SILENCE;
    let sectionChanged = false;
    if (phaseId !== this.phaseId) {
      // In den ersten Sekunden findet die Phasenerkennung erst ihren Stand: das ist der Einstieg, kein Wechsel.
      sectionChanged = nowMs - this.startedMs >= SETTLE_MS;
      this.phaseId = phaseId;
      if (sectionChanged) { m.section = PHASE_SECTION[phaseId] ?? 'unknown'; m.sectionIndex += 1; }
    }
    if (!silent && (sectionChanged || this.bars - this.decidedAtBar >= PHRASE_BARS)) {
      this.decidedAtBar = this.bars;
      if (sectionChanged || this.bars >= this.modelUntilBar) {
        this.modelUntilBar = -Infinity;
        this.queue({ look: this.rules(), source: 'rules', cut: sectionChanged, sinceMs: nowMs });
      }
    }
    return this.applyDue(boundary, nowMs);
  }

  /** Vorschlag eines Modells; gilt ab der nächsten Taktgrenze bis zum nächsten Abschnitt. */
  propose(decision: Decision, nowMs: number, source: 'model' | 'text' = 'model'): void {
    const look = { ...decision.look };
    // Ausdrückliche Liste statt „auto“: nur so sind Flackereffekte ausgeschlossen und der Pod zeigt dasselbe.
    if (look.effects === 'auto') delete look.effects;
    else if (Array.isArray(look.effects)) {
      look.effects = look.effects.filter((e) => !FLICKER_EFFECTS.includes(e.id)).slice(0, 4);
      if (look.effects.length === 0) delete look.effects;
    }
    if (Object.keys(look).length === 0) return;
    this.modelUntilBar = this.bars + 2 * PHRASE_BARS;
    if (source === 'text') this.hold(look, nowMs);
    this.queue({ look, source, cut: source === 'text' && changesScene(look), sinceMs: nowMs }, source === 'text');
  }

  /** Handeingriff: gilt sofort und bleibt `HOLD_MS` stehen. */
  override(look: Partial<VisualLook>, nowMs: number): void {
    this.hold(look, nowMs);
    this.commit(look, 'manual', nowMs);
  }

  /** Textwunsch über feste Stichwörter. `null` = nicht verstanden. */
  request(text: string, nowMs: number): string | null {
    const parsed = parseRequest(text, this.look);
    if (!parsed) return null;
    if (parsed.release) {
      this.holds.clear();
      this.modelUntilBar = -Infinity;
      this.queue({ look: this.rules(), source: 'rules', cut: false, sinceMs: nowMs }, true);
      return parsed.note;
    }
    this.hold(parsed.look, nowMs);
    this.queue({ look: parsed.look, source: 'text', cut: changesScene(parsed.look), sinceMs: nowMs }, true);
    return parsed.note;
  }

  /** Szenenwechsel jetzt? (nur im Bild der Entscheidung wahr) */
  get cut(): boolean { return this.cutNow; }

  isHeld(field: keyof VisualLook, nowMs = this.lastMs): boolean {
    return (this.holds.get(field) ?? -Infinity) > nowMs;
  }

  private hold(look: Partial<VisualLook>, nowMs: number): void {
    for (const key of Object.keys(look) as Array<keyof VisualLook>) this.holds.set(key, nowMs + HOLD_MS);
  }

  private queue(next: Pending, byUser = false): void {
    // Ein wartender Wunsch des Halters wird ergänzt, nie von Regeln oder Modell ersetzt.
    if (this.pending?.source === 'text') {
      if (byUser) this.pending = { ...next, look: { ...this.pending.look, ...next.look }, cut: next.cut || this.pending.cut, sinceMs: this.pending.sinceMs };
      return;
    }
    this.pending = next;
  }

  private applyDue(boundary: boolean, nowMs: number): boolean {
    const p = this.pending;
    if (!p) return false;
    if (nowMs - this.changedAtMs < MIN_CHANGE_MS) return false;
    // Die Höchstwartezeit zählt erst, wenn der Mindestabstand vorbei ist; sonst fiele der Wechsel neben den Takt.
    if (!boundary && nowMs - Math.max(p.sinceMs, this.changedAtMs + MIN_CHANGE_MS) < MAX_WAIT_MS) return false;
    this.pending = null;
    const look: Partial<VisualLook> = {};
    for (const key of Object.keys(p.look) as Array<keyof VisualLook>) {
      if (p.source === 'text' || !this.isHeld(key, nowMs)) Object.assign(look, { [key]: p.look[key] });
    }
    this.cutNow = p.cut;
    return this.commit(look, p.source, nowMs);
  }

  private commit(look: Partial<VisualLook>, source: LookSource, nowMs: number): boolean {
    const next = { ...this.look, ...look };
    if (JSON.stringify(next) === JSON.stringify(this.look)) return false;
    this.look = next;
    this.source = source;
    this.changedAtMs = nowMs;
    this.revision += 1;
    return true;
  }

  private rules(): Partial<VisualLook> {
    this.decisions += 1;
    const m = this.music;
    const base = ruleDecision({ music: m, look: this.look, catalog: this.catalog }).look;
    const max = base.maxEffects ?? 2;
    const band = max <= 1 ? 'ruhig' : max === 2 ? 'mittel' : 'hart';
    const styles = STYLES[m.section][m.melody > 0.45 ? 'melody' : 'plain'].filter((id) => id !== this.look.presetId);
    const key = `${m.sectionIndex}|${this.decisions}`;
    const presetId = styles[hash(this.seed, 'style' + key) % styles.length];
    return { ...base, mood: null, presetId, effects: this.pickEffects(EFFECT_POOL[band], max, m.energy, key) };
  }

  private pickEffects(pool: readonly string[], max: number, energy: number, key: string): Array<{ id: string; amount: number }> {
    const ranked = [...pool].sort((a, b) => hash(this.seed, a + key) - hash(this.seed, b + key));
    // Der vorige Satz soll nicht unverändert wiederkommen.
    if (max === 1 && ranked[0] === this.lastEffects) ranked.push(ranked.shift()!);
    const groups = new Set<string>();
    const picks: Array<{ id: string; amount: number }> = [];
    for (const id of ranked) {
      const group = effectById(id)?.group;
      if (!group || groups.has(group)) continue;
      groups.add(group);
      picks.push({ id, amount: Math.round((0.35 + 0.45 * energy) * 100) / 100 });
      if (picks.length >= max) break;
    }
    this.lastEffects = picks.map((p) => p.id).join(' ');
    return picks;
  }
}

function changesScene(look: Partial<VisualLook>): boolean {
  return look.energy !== undefined || look.mood !== undefined;
}

// ---- Szenenwahl ------------------------------------------------------------------

/**
 * Lenkt den eben gefallenen Wechsel auf eine Szene, die zu Stimmung und Energie des Looks passt. Passt die Wahl der
 * Show bereits oder gibt es nichts Passendes, bleibt sie. Zuletzt gezeigte Szenen bleiben gesperrt.
 */
export function steerScene(scenes: readonly ShowScene[], before: ShowState, chosen: ShowState, look: VisualLook): ShowState {
  if (!look.energy && !look.mood) return chosen;
  const recent = new Set([...(before.recent ?? []), before.index]);
  const matching = (mood: boolean) => scenes.flatMap((s, i) =>
    !recent.has(i) && (!look.energy || s.energy === look.energy) && (!mood || !look.mood || s.mood === look.mood) ? [i] : []);
  let pool = matching(true);
  if (pool.length === 0 && look.mood && look.energy) pool = matching(false);
  if (pool.length === 0 || pool.includes(chosen.index)) return chosen;
  const index = pool[hash(chosen.seed ?? 0, String(chosen.transitions)) % pool.length];
  return { ...chosen, index, recent: [...(chosen.recent ?? []).slice(0, -1), index], lastMood: scenes[index].mood ?? null };
}

/** Szenenliste mit Mindeststandzeit: kurze Clips laufen als Schleife weiter, statt im Dreisekundentakt zu wechseln. */
export function withDwell(scenes: readonly ShowScene[], minDwellS: number): ShowScene[] {
  return scenes.map((s) => (s.durationS >= minDwellS && (s.mediaDurationS ?? Infinity) >= minDwellS ? s
    : { ...s, durationS: Math.max(s.durationS, minDwellS), mediaDurationS: undefined }));
}

// ---- Textwunsch ohne Modell ------------------------------------------------------

const CALM: Partial<VisualLook> = { energy: 'ruhig', fadeS: 2.5, minDwellS: 12, maxEffects: 1, effects: [{ id: 'bloom', amount: 0.4 }] };
const HARD: Partial<VisualLook> = { energy: 'hart', fadeS: 0.3, minDwellS: 3, maxEffects: 3, effects: [{ id: 'kaleido', amount: 0.7 }, { id: 'rgbsplit', amount: 0.6 }, { id: 'feedback', amount: 0.5 }] };

const PRESET_WORDS: ReadonlyArray<[RegExp, string]> = [
  [/fra[ck]tal|fraktal/, 'fractal'], [/plasma/, 'plasma'], [/stern|weltall|gala[xk]|planet|starfield/, 'starfield'],
  [/partikel|particle/, 'particles'], [/geometr/, 'geometry'], [/wasser|\beis\b|liquid|water/, 'liquid'],
  [/feuer|flamm|inferno|fire/, 'inferno'], [/verlauf|gradient/, 'gradient'], [/gitter|neon|industri/, 'neongrid'],
  [/psy|hypno/, 'psy'], [/schwarz.?wei|noir|\bfilm\b/, 'noir'], [/wireframe|\blinien|strich/, 'wireframe'],
];
const EFFECT_WORDS: ReadonlyArray<[RegExp, string]> = [
  [/kaleido/, 'kaleido'], [/pixel/, 'hexpixel'], [/leucht|glow|bloom/, 'bloom'], [/echo|spuren|trails/, 'echo'],
  [/spiegel|mirror/, 'mirrorquad'], [/rgb/, 'rgbsplit'], [/raster|halftone|punkte/, 'halftone'], [/kanten|\bedge/, 'edge'],
  [/feedback|rückkopplung/, 'feedback'], [/verzerr|distort/, 'distort'], [/rauschen|noise|körn/, 'noise'], [/ascii|buchstaben/, 'ascii'],
  [/glitch|zerbrochen|splitter/, 'voronoi'],
];

/** Stichwortregeln für den Freitext des Halters. Unbekanntes liefert `null` statt einer erfundenen Deutung. */
export function parseRequest(text: string, look: VisualLook): { look: Partial<VisualLook>; note: string; release?: boolean } | null {
  const t = text.toLowerCase().trim().slice(0, 200);
  if (!t) return null;
  if (/automati|\bauto\b|von (selbst|allein)|freigeb/.test(t)) return { look: {}, note: 'Regie wieder automatisch', release: true };
  const out: Partial<VisualLook> = {};
  const notes: string[] = [];
  const add = (part: Partial<VisualLook>, note: string) => { Object.assign(out, part); notes.push(note); };

  if (/ruhig|sanft|langsam|entspann|chill|calm|weniger hekt/.test(t)) add(CALM, 'ruhiger');
  else if (/härter|\bhart|heftig|wilder|schneller|mehr energie|krasser|harder/.test(t)) add(HARD, 'härter');
  if (/düster|duester|dunkel|dark/.test(t)) add({ mood: 'duester' }, 'düstere Szenen');
  else if (/lustig|witzig|fröhlich|funny/.test(t)) add({ mood: 'lustig' }, 'lustige Szenen');
  else if (/\bcool/.test(t)) add({ mood: 'cool' }, 'coole Szenen');
  const preset = PRESET_WORDS.find(([re]) => re.test(t))?.[1];
  if (preset) add({ presetId: preset }, `Stil ${VISUAL_PRESETS.find((p) => p.id === preset)?.label ?? preset}`);
  const off = /(ohne|keine)\s+(\w+\s+)?effekt|effekte?\s+(aus|weg)/.test(t);
  if (off) add({ effects: 'off' }, 'ohne Effekte');
  else {
    const wanted = EFFECT_WORDS.filter(([re]) => re.test(t)).map(([, id]) => id);
    const without = /ohne|kein|weniger/.test(t);
    const now = Array.isArray(look.effects) ? look.effects : [];
    if (wanted.length > 0 && without) {
      const rest = now.filter((e) => !wanted.includes(e.id));
      add({ effects: rest.length ? rest : 'off' }, `ohne ${wanted.join(', ')}`);
    } else if (wanted.length > 0) {
      add({ effects: [...wanted.map((id) => ({ id, amount: 0.7 })), ...now.filter((e) => !wanted.includes(e.id))].slice(0, 4) }, `Effekt ${wanted.join(', ')}`);
    } else if (/weniger effekt/.test(t)) add({ effects: now.length > 1 ? now.slice(0, 1) : 'off' }, 'weniger Effekte');
    else if (/mehr effekt/.test(t)) {
      const extra = EFFECTS.find((e) => (EFFECT_POOL.mittel as readonly string[]).includes(e.id) && !now.some((n) => n.id === e.id));
      add({ effects: [...now, ...(extra ? [{ id: extra.id, amount: 0.6 }] : [])].slice(0, 4) }, 'mehr Effekte');
    }
  }
  if (/(länger|weicher|langsamer).{0,12}(blend|übergäng)|weiche übergänge/.test(t)) add({ fadeS: 3 }, 'lange Überblendungen');
  else if (/(kürzer|härter|schneller|harte).{0,12}(blend|übergäng|schnitt)/.test(t)) add({ fadeS: 0.2 }, 'kurze Überblendungen');
  return notes.length ? { look: out, note: notes.join(', ') } : null;
}

/** Nur bekannte Effekte mit begrenzter Stärke (gleiche Regel wie `validate_effects` im Pod). */
export function cleanEffectList(raw: unknown): Array<{ id: string; amount: number }> | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 6) return null;
  const out: Array<{ id: string; amount: number }> = [];
  for (const entry of raw as unknown[]) {
    const e = entry as { id?: unknown; amount?: unknown } | null;
    if (!e || typeof e.id !== 'string' || !EFFECT_IDS.includes(e.id) || typeof e.amount !== 'number' || !Number.isFinite(e.amount)) return null;
    if (!out.some((x) => x.id === e.id)) out.push({ id: e.id, amount: Math.min(1, Math.max(0.1, e.amount)) });
  }
  return out;
}
