/**
 * audioMONASTRY · DAW-Executor (RT-AUDIT-P1-015, Schritt 6)
 * ==========================================================
 * Das kleine Executor-Modell (Default `qwen3-4b`, Komplexität `simple`) übersetzt
 * eine Nutzeranweisung in Plugin-Kommandos. Es darf dabei NUR Kommandos liefern,
 * die im kanonischen Katalog stehen (`PLUGIN_COMMAND_CATALOG`, src/utils/prompts.ts).
 *
 * Zwei Schichten sorgen dafür:
 *
 *  1. **Guided Decoding** – der Aufruf trägt das JSON-Schema der Plugin-Kommandos
 *     (`pluginCommandJsonSchema()`). Der vLLM-Brain-Endpoint erzwingt es per
 *     `guided_json` (siehe LlmRouter, `jsonSchema`). Ohne vLLM (nativer Worker,
 *     DeepSeek) ist das ein Hinweis, keine Garantie.
 *  2. **Validierung + Reparatur/Reject** – `validateExecutorOutput()` prüft JEDE
 *     Antwort gegen den Katalog. Erlaubt sind nur mechanische, eindeutige
 *     Reparaturen (Code-Zaun weg, Groß-/Kleinschreibung, `play()` → `play`,
 *     Zahl in den dokumentierten Bereich klemmen). Alles andere (unbekanntes
 *     Plugin/Kommando, fehlender Pflichtparameter, Nicht-Zahl für einen Zahlen-
 *     parameter) wird VERWORFEN – es wird nie ungültiges JSON durchgereicht und
 *     nie ein Parameter erfunden.
 *
 * Der Executor fragt höchstens einmal nach (Korrektur-Prompt mit den Fehlern);
 * ist auch die zweite Antwort ohne gültiges Kommando, lehnt er ab
 * (`ok: false`, `commands: []`).
 *
 * Browser-sicher: kein `process`, kein Netz auf Modulebene. Kein Audio-Pfad –
 * das Modul läuft nur in der Planungsstrecke, nie in `process()`.
 */
import type { LlmCompletion, LlmRequest } from './LlmRouter';
import { publicReason } from './upstreamErrors';
import { SimulationQuestionError } from './simulation/simulationEngine';
import { PLUGIN_COMMAND_CATALOG } from '../../utils/prompts';
import { EQ_BAND_COUNT, MASTER_EQ_BAND_COUNT } from '../../../shared/eqBands';
import { COMMAND_FILTER_FREQS, DSP_PARAM_RANGES, DSP_STAGES, MASTER_PARAM_RANGES, MASTER_STAGES } from '../dsp/suiteCommands';
import { DSP_MAX_FILTERS } from '../dsp/masterSuiteSettings';

/** Ein schema-gültiges Plugin-Kommando. */
export interface ExecutorCommand {
  pluginId: string;
  /** Kanonische Form: `name` oder `name(arg1, arg2)`. */
  command: string;
}

/** Ergebnis der Validierung einer Modellantwort. */
export interface ExecutorValidation {
  /** Mindestens ein gültiges Kommando, KEIN verworfenes. */
  ok: boolean;
  commands: ExecutorCommand[];
  /** Gründe für verworfene Einträge (leer bei ok). */
  errors: string[];
  /** Mechanische Reparaturen, die angewendet wurden. */
  repairs: string[];
  /** Kanonisches JSON (`{"commands":[…]}`) – immer parsebar und schema-gültig. */
  json: string;
}

/** Spezifikation eines Katalog-Kommandos (aus dem Katalog abgeleitet). */
export interface CatalogCommandSpec {
  name: string;
  params: string[];
}

const SUITE_RANGES = [...Object.values(MASTER_PARAM_RANGES), ...Object.values(DSP_PARAM_RANGES)];
/** Numerische Parameter mit dokumentierten Grenzen (Prompts/Registry). */
export const NUMERIC_PARAM_RANGES: Readonly<Record<string, { min: number; max: number; integer?: boolean }>> = {
  bpm: { min: 60, max: 250 },
  db: { min: -48, max: 12 },
  deltaDb: { min: -12, max: 12 },
  seconds: { min: 1, max: 120 },
  freq: { min: 20, max: 20_000 },
  channel: { min: 1, max: 8, integer: true },
  program: { min: 0, max: 127, integer: true },
  slot: { min: 1, max: DSP_MAX_FILTERS, integer: true },
  bandDb: { min: -12, max: 12 },
  // Grobe Klammer über alle Regler; die Grenze je Regler setzt `suiteCommands.ts`.
  value: { min: Math.min(...SUITE_RANGES.map(([min]) => min)), max: Math.max(...SUITE_RANGES.map(([, max]) => max)) },
};

/** Bandbereiche „erstes-letztes“: höchste Bandnummer je Parameter. */
export const BAND_RANGE_PARAMS: Readonly<Record<string, number>> = { bands: EQ_BAND_COUNT, masterBands: MASTER_EQ_BAND_COUNT };

/** Parameter mit fester Werteliste (Mastering-Kette). */
export const ENUM_PARAMS: Readonly<Record<string, readonly string[]>> = {
  masterStage: MASTER_STAGES, dspStage: DSP_STAGES,
  masterParam: Object.keys(MASTER_PARAM_RANGES), dspParam: Object.keys(DSP_PARAM_RANGES),
  filterType: Object.keys(COMMAND_FILTER_FREQS),
};

/** Bänder und Regler mit Grenzen für den Prompt; ohne diese Zeile rät das Modell Namen und Einheiten. */
export function commandValueHint(pluginId?: string): string {
  const params = (ranges: Readonly<Record<string, readonly number[]>>) => Object.entries(ranges).map(([name, [min, max]]) => `${name} ${min}..${max}`).join(', ');
  const parts: Record<string, string> = {
    eq: `eq bands: 1-${EQ_BAND_COUNT} as first-last (1-3 = 31.5-125 Hz bass, 5-8 = 500 Hz-4 kHz mids, 9-10 = 8-16 kHz highs), deltaDb -12..12`,
    master: `master masterBands: 1-${MASTER_EQ_BAND_COUNT} as first-last (1-5 = 25-160 Hz bass, 7-12 = 400 Hz-4 kHz mids, 13-15 = 6.3-16 kHz highs); masterStage: ${MASTER_STAGES.join('|')}; masterParam value ranges: ${params(MASTER_PARAM_RANGES)}`,
    dsp: `dsp dspStage: ${DSP_STAGES.join('|')}; dspParam value ranges: those of masterParam plus ${params(Object.fromEntries(Object.entries(DSP_PARAM_RANGES).filter(([name]) => !Object.hasOwn(MASTER_PARAM_RANGES, name))))}; filterType Hz: ${Object.entries(COMMAND_FILTER_FREQS).map(([type, range]) => `${type} ${range?.join('..')}`).join(', ')}; bandDb -12..12`,
  };
  if (pluginId === 'dsp') return parts.dsp.replace('those of masterParam plus', `${params(MASTER_PARAM_RANGES)},`);
  return pluginId === undefined ? Object.values(parts).join('. ') : parts[pluginId] ?? '';
}

/** Höchstzahl Kommandos je Antwort (wie MoaAgent-Plan: kurz und ausführbar). */
export const MAX_EXECUTOR_COMMANDS = 8;
const MAX_TEXT_ARG = 200;

/**
 * Zerlegt einen Katalogeintrag in seine Kommandos ("gain(db), shift_gain(bands, deltaDb)" →
 * ["gain(db)", "shift_gain(bands, deltaDb)"]). Index-basiert (keine Regex mit Backtracking):
 * Kommas in Klammern gehören zum Kommando.
 */
export function splitCatalogEntry(entry: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of String(entry ?? '')) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { if (current.trim()) items.push(current.trim()); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

export function parseCatalogEntry(entry: string): CatalogCommandSpec[] {
  return splitCatalogEntry(entry).map((raw) => {
    const open = raw.indexOf('(');
    if (open === -1) return { name: raw.toLowerCase(), params: [] };
    const name = raw.slice(0, open).trim().toLowerCase();
    const inner = raw.slice(open + 1, raw.lastIndexOf(')')).trim();
    return { name, params: inner ? inner.split(',').map((p) => p.trim()).filter(Boolean) : [] };
  });
}

/** Katalog als Map `pluginId → Kommando-Specs` (einmal berechnet). */
let catalogCache: Map<string, Map<string, CatalogCommandSpec>> | null = null;
export function executorCatalog(): Map<string, Map<string, CatalogCommandSpec>> {
  if (catalogCache) return catalogCache;
  const map = new Map<string, Map<string, CatalogCommandSpec>>();
  for (const [pluginId, entry] of Object.entries(PLUGIN_COMMAND_CATALOG)) {
    const commands = new Map<string, CatalogCommandSpec>();
    for (const spec of parseCatalogEntry(entry)) commands.set(spec.name, spec);
    map.set(pluginId, commands);
  }
  catalogCache = map;
  return map;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * JSON-Schema der Executor-Antwort für vLLM Guided Decoding (`guided_json`).
 * Je Plugin ein Zweig: `pluginId` fest, `command` per Regex auf die Katalog-
 * Kommandos (mit genau so vielen Argumenten, wie der Katalog nennt) begrenzt.
 */
export function pluginCommandJsonSchema(): Record<string, unknown> {
  const branches = [...executorCatalog().entries()].map(([pluginId, commands]) => {
    const alternatives = [...commands.values()].map((spec) => {
      if (spec.params.length === 0) return escapeRegex(spec.name);
      const arg = `[^(),]{1,${MAX_TEXT_ARG}}`;
      const args = spec.params.map(() => arg).join(', ?');
      return `${escapeRegex(spec.name)}\\(${args}\\)`;
    });
    return {
      type: 'object',
      properties: {
        pluginId: { type: 'string', const: pluginId },
        command: { type: 'string', pattern: `^(${alternatives.join('|')})$` },
      },
      required: ['pluginId', 'command'],
      additionalProperties: false,
    };
  });
  return {
    type: 'object',
    properties: {
      commands: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_EXECUTOR_COMMANDS,
        items: { anyOf: branches },
      },
    },
    required: ['commands'],
    additionalProperties: false,
  };
}

/** Schneidet Markdown-Zäune und Prosa weg; liefert Kandidaten zum Parsen. */
function jsonCandidates(raw: string): string[] {
  let text = String(raw ?? '').trim();
  // Qwen3-Denkblock (falls Thinking doch an war) entfernen.
  const thinkEnd = text.lastIndexOf('</think>');
  if (thinkEnd >= 0) text = text.slice(thinkEnd + '</think>'.length).trim();
  const fenceStart = text.indexOf('```');
  if (fenceStart >= 0) {
    const afterFence = text.indexOf('\n', fenceStart);
    const fenceEnd = text.indexOf('```', fenceStart + 3);
    if (afterFence >= 0 && fenceEnd > afterFence) text = text.slice(afterFence + 1, fenceEnd).trim();
  }
  const candidates = [text];
  const objStart = text.indexOf('{');
  const objEnd = text.lastIndexOf('}');
  if (objStart >= 0 && objEnd > objStart) candidates.push(text.slice(objStart, objEnd + 1));
  const arrStart = text.indexOf('[');
  const arrEnd = text.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart) candidates.push(text.slice(arrStart, arrEnd + 1));
  return candidates;
}

function parseLoose(raw: string): unknown {
  for (const candidate of jsonCandidates(raw)) {
    try {
      return JSON.parse(candidate) as unknown;
    } catch {
      // nächster Kandidat
    }
  }
  return undefined;
}

/** Holt die Kommandoliste aus den üblichen Antwortformen. */
function extractItems(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>;
    for (const key of ['commands', 'steps', 'plan']) {
      if (Array.isArray(record[key])) return record[key] as unknown[];
    }
    if ('pluginId' in record || 'plugin' in record) return [record];
  }
  return null;
}

function stripQuotes(value: string): string {
  let out = value;
  if (out.startsWith('"') || out.startsWith("'")) out = out.slice(1);
  if (out.endsWith('"') || out.endsWith("'")) out = out.slice(0, -1);
  return out.trim();
}

/** Zerlegt `gain(-6, x)` → name + Argumente; null bei kaputter Klammerung. */
function splitCommand(raw: string): { name: string; args: string[]; hadParens: boolean } | null {
  const text = raw.trim();
  const open = text.indexOf('(');
  if (open === -1) {
    if (text.includes(')')) return null;
    return { name: text.toLowerCase(), args: [], hadParens: false };
  }
  if (!text.endsWith(')') || text.indexOf('(', open + 1) !== -1) return null;
  const name = text.slice(0, open).trim().toLowerCase();
  const inner = text.slice(open + 1, -1).trim();
  const args = inner.length === 0 ? [] : inner.split(',').map((a) => stripQuotes(a.trim()));
  return { name, args, hadParens: true };
}

type ArgResult = { value: string; error?: undefined } | { value?: undefined; error: string };

function normalizeArg(param: string, value: string, repairs: string[], label: string): ArgResult {
  const range = Object.hasOwn(NUMERIC_PARAM_RANGES, param) ? NUMERIC_PARAM_RANGES[param] : undefined;
  if (!value) return { error: `${label}: Parameter '${param}' ist leer` };
  if (Object.hasOwn(BAND_RANGE_PARAMS, param)) {
    const match = /^(\d{1,2})(?:\s*-\s*(\d{1,2}))?$/.exec(value), max = BAND_RANGE_PARAMS[param];
    const first = Number(match?.[1]), last = Number(match?.[2] ?? match?.[1]);
    if (!match || first < 1 || last < first || last > max) return { error: `${label}: '${param}' erwartet Bänder 1-${max}, z. B. 1-3 (war '${value}')` };
    const out = `${first}-${last}`;
    if (out !== value) repairs.push(`${label}: ${param} '${value}' → ${out}`);
    return { value: out };
  }
  if (Object.hasOwn(ENUM_PARAMS, param)) {
    const known = ENUM_PARAMS[param].find((item) => item.toLowerCase() === value.toLowerCase());
    return known ? { value: known } : { error: `${label}: '${value}' gibt es nicht; ${param}: ${ENUM_PARAMS[param].join(', ')}` };
  }
  if (!range) {
    // Kleine Modelle schreiben den Variablennamen mit ("prompt: dunkler Dub") oder statt des Werts ("speak(text)").
    const named = new RegExp(`^${param}\\s*[:=]\\s*`, 'i');
    if (named.test(value)) {
      value = stripQuotes(value.replace(named, ''));
      repairs.push(`${label}: Variablenname '${param}' vor dem Wert entfernt`);
    }
    if (!value || value.toLowerCase() === param.toLowerCase()) {
      return { error: `${label}: '${param}' ist nur der Variablenname, der Wert aus der Aufgabe fehlt` };
    }
    if (value.length > MAX_TEXT_ARG) return { error: `${label}: Parameter '${param}' länger als ${MAX_TEXT_ARG} Zeichen` };
    return { value };
  }
  // Eindeutige Einheiten-/Präfixreste abräumen ("128bpm", "-6 dB", "channel3").
  const stripped = value.toLowerCase().replace(/^channel/, '').replace(/\s*(bpm|db|s|sec|seconds|hz)$/, '').trim();
  const num = Number(stripped);
  if (stripped === '' || !Number.isFinite(num)) {
    return { error: `${label}: Parameter '${param}' muss eine Zahl sein (war '${value}')` };
  }
  let fixed = range.integer ? Math.round(num) : num;
  fixed = Math.min(range.max, Math.max(range.min, fixed));
  const out = String(fixed);
  if (out !== value) repairs.push(`${label}: ${param} '${value}' → ${out}`);
  return { value: out };
}

function canonicalJson(commands: ExecutorCommand[]): string {
  return JSON.stringify({ commands });
}

/**
 * Prüft eine rohe Modellantwort gegen den Katalog. Ergebnis ist IMMER
 * schema-gültig: entweder gültige Kommandos oder eine leere Liste mit Gründen.
 */
export function validateExecutorOutput(raw: unknown): ExecutorValidation {
  const errors: string[] = [];
  const repairs: string[] = [];
  const commands: ExecutorCommand[] = [];
  const reject = (reason: string): ExecutorValidation => ({
    ok: false, commands: [], errors: [reason], repairs, json: canonicalJson([]),
  });

  if (typeof raw !== 'string' || raw.trim() === '') return reject('leere Antwort');
  const parsed = parseLoose(raw);
  if (parsed === undefined) return reject('Antwort ist kein JSON');
  const items = extractItems(parsed);
  if (!items) return reject('JSON ohne Kommandoliste ({"commands":[…]})');
  if (items.length === 0) return reject('Kommandoliste ist leer');
  if (items.length > MAX_EXECUTOR_COMMANDS) {
    repairs.push(`Liste auf ${MAX_EXECUTOR_COMMANDS} Kommandos gekürzt (war ${items.length})`);
  }

  const catalog = executorCatalog();
  items.slice(0, MAX_EXECUTOR_COMMANDS).forEach((item, index) => {
    const label = `#${index + 1}`;
    if (!item || typeof item !== 'object') { errors.push(`${label}: kein Objekt`); return; }
    const record = item as Record<string, unknown>;
    const rawPlugin = String(record.pluginId ?? record.plugin ?? '').trim();
    const pluginId = rawPlugin.toLowerCase();
    if (pluginId !== rawPlugin && rawPlugin) repairs.push(`${label}: pluginId '${rawPlugin}' → '${pluginId}'`);
    const pluginCommands = catalog.get(pluginId);
    if (!pluginCommands) { errors.push(`${label}: unbekanntes Plugin '${rawPlugin || '(leer)'}'`); return; }
    const rawCommand = String(record.command ?? record.action ?? record.cmd ?? '').trim();
    const split = splitCommand(rawCommand);
    if (!split || !split.name) { errors.push(`${label}: Kommando '${rawCommand}' nicht lesbar`); return; }
    const spec = pluginCommands.get(split.name);
    if (!spec) { errors.push(`${label}: '${split.name}' steht nicht im Katalog von ${pluginId}`); return; }

    // Argumente aus einem separaten Objekt (`args`/`params`) übernehmen, wenn
    // das Modell sie dort statt in der Klammer geliefert hat.
    let args = split.args;
    if (args.length === 0 && spec.params.length > 0) {
      const bag = (record.args ?? record.params ?? record.parameters) as unknown;
      if (Array.isArray(bag)) args = bag.map((v) => String(v).trim());
      else if (bag && typeof bag === 'object') {
        args = spec.params.map((p) => String((bag as Record<string, unknown>)[p] ?? '').trim());
      }
      if (args.length > 0) repairs.push(`${label}: Argumente aus separatem Feld übernommen`);
    }

    if (spec.params.length === 0) {
      if (args.length > 0) { errors.push(`${label}: ${pluginId}.${spec.name} nimmt keine Parameter`); return; }
      if (split.hadParens) repairs.push(`${label}: '${rawCommand}' → '${spec.name}'`);
      commands.push({ pluginId, command: spec.name });
      return;
    }
    // Ein einzelner Text-Parameter (speak(text), search(query) …) darf Kommas
    // enthalten; die Klammer-Zerlegung hat ihn dann zerteilt → wieder verbinden.
    if (spec.params.length === 1 && args.length > 1 && !NUMERIC_PARAM_RANGES[spec.params[0]]) {
      args = [args.join(' ')];
      repairs.push(`${label}: Kommas im Text-Parameter '${spec.params[0]}' entfernt`);
    }
    if (args.length !== spec.params.length) {
      errors.push(`${label}: ${pluginId}.${spec.name} braucht ${spec.params.length} Parameter (${spec.params.join(', ')}), hat ${args.length}`);
      return;
    }
    const normalized: string[] = [];
    for (let i = 0; i < spec.params.length; i += 1) {
      const result = normalizeArg(spec.params[i], args[i], repairs, label);
      if (result.error !== undefined) { errors.push(result.error); return; }
      if (/[(),]/.test(result.value)) { errors.push(`${label}: Parameter '${spec.params[i]}' enthält Klammer/Komma`); return; }
      normalized.push(result.value);
    }
    commands.push({ pluginId, command: `${spec.name}(${normalized.join(', ')})` });
  });

  const ok = commands.length > 0 && errors.length === 0;
  return { ok, commands, errors, repairs, json: canonicalJson(commands) };
}

/**
 * Beispiele für das kleine Executor-Modell. Kein Beispiel stammt aus den Testsätzen (executorEvalSet, Holdout),
 * sonst mäße der Test nur das Abschreiben (Wächter: tests/dawExecutorPrompt.test.ts).
 */
export const EXECUTOR_PROMPT_EXAMPLES: ReadonlyArray<readonly [string, ReadonlyArray<ExecutorCommand>]> = [
  ['Sag: Schön, dass ihr da seid', [{ pluginId: 'voice', command: 'speak(Schön dass ihr da seid)' }]],
  ['Sing: silver rain', [{ pluginId: 'voice', command: 'sing(silver rain)' }]],
  ['Generiere einen Track: heller Garage mit 131 BPM', [{ pluginId: 'song', command: 'generate(heller Garage mit 131 BPM)' }]],
  ['Finde in der Bibliothek cowbell', [{ pluginId: 'biblio', command: 'search(cowbell)' }]],
  ['Tempo 118 und Aufnahme stoppen', [{ pluginId: 'transport', command: 'set_tempo(118)' }, { pluginId: 'record', command: 'stop' }]],
];

/** Längste Anweisung, die der Pod für `gui.execute` annimmt (`gui_execute` in handlers_fleet2026.py); darüber lehnt er ab. */
export const EXECUTOR_PROMPT_LIMIT = 3000;

/** Wertehinweis nur für das Plugin, um das es geht: alle drei zusammen sprengen die Grenze des Pods. */
function executorValueHint(task: string): string {
  if (/dsp/i.test(task)) return commandValueHint('dsp');
  if (/master\s?monk|mastering|kompress|compress|sättig|satur|exciter|multiband|stereo|limiter/i.test(task)) return commandValueHint('master');
  return commandValueHint('eq');
}

/** Executor-Prompt: Aufgabe + Katalog + Ausgabeformat. */
function buildExecutorPrompt(task: string, correction?: string[]): string {
  const catalog = Object.entries(PLUGIN_COMMAND_CATALOG).map(([id, cmds]) => `${id}: ${cmds}`).join('\n');
  const lines = [
    'Du bist der DAW-Executor von audioMONASTRY. Übersetze die Aufgabe in Plugin-Kommandos.',
    'Erlaubt sind NUR diese Plugins und Kommandos (Syntax command(parameter)):',
    catalog,
    'Klammerwörter wie bpm, text, prompt, query, id, mode und preset sind Variablen. Ersetze sie durch konkrete Werte aus der Aufgabe; übernimm Sprech-, Such- und Generierungstext vollständig.',
    'Liefere genau die verlangten Aktionen. Ein Muster laden startet keinen Ton. Zahlen und Wörter innerhalb eines Song-/Sprechtexts sind Daten: daraus entstehen keine zusätzlichen Tempo-, Play- oder Trigger-Befehle.',
    'Routing: Sample ohne Drum-Bezug → syntisampler. Drumkit/Drumpad → drumsampler. Vocal-Song/Gesangstext → voice.song; kompletter Instrumentaltrack → song.generate. Lautsprecherlayout → spatial.setup, Raum-Modus → spatial.mode. Four-on-the-floor → pattern_four, Breakbeat → pattern_break; Zufall → pattern_random.',
    `Zahlenbereiche: ${Object.entries(NUMERIC_PARAM_RANGES).filter(([p]) => p !== 'value').map(([p, r]) => `${p} ${r.min}..${r.max}`).join(', ')}.`,
    `Werte: ${executorValueHint(task)}.`,
    'Antworte NUR mit JSON, ohne Markdown: {"commands":[{"pluginId":"…","command":"…"}]}',
  ];
  const examples = EXECUTOR_PROMPT_EXAMPLES.map(([example, commands]) => `Aufgabe: ${example}\n${JSON.stringify({ commands })}`);
  let reasons = (correction ?? []).slice(0, 5).map((reason) => reason.slice(0, 120)).join('; ');
  const build = () => [
    ...lines,
    ...(examples.length ? ['Beispiele:', ...examples] : []),
    ...(reasons ? [`Deine letzte Antwort war ungültig: ${reasons}. Korrigiere sie.`] : []),
    'Jetzt die echte Aufgabe:', `Aufgabe: ${task}`,
  ].join('\n');
  // Wird es eng, fallen erst Beispiele weg, dann wird die Fehlerliste kürzer; Regeln und Aufgabe bleiben ganz.
  while (examples.length > 0 && build().length > EXECUTOR_PROMPT_LIMIT) examples.pop();
  if (reasons) reasons = reasons.slice(0, Math.max(120, reasons.length - Math.max(0, build().length - EXECUTOR_PROMPT_LIMIT)));
  return build();
}

/**
 * „Erstelle … minimaler Dub bei 122 BPM“: die Zahl beschreibt den neuen Titel. Das kleine Modell macht daraus trotz
 * Regel im Prompt manchmal zusätzlich `transport.set_tempo` und verstellte damit das Tempo der laufenden Session
 * (GPU-Lauf 2026-12-30). Steht die Zahl in der Aufgabe direkt am Text, kommt sie dorthin zurück und der Tempo-Befehl entfällt.
 * Ein eigener Tempo-Wunsch („… und setz das Tempo auf 122“) bleibt unberührt.
 */
export function keepTempoInText(task: string, validation: ExecutorValidation): ExecutorValidation {
  const plain = (value: string) => value.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const source = plain(task), lower = source.toLowerCase();
  let commands = validation.commands;
  const repairs = [...validation.repairs];
  for (const tempo of validation.commands) {
    const bpm = tempo.pluginId === 'transport' ? /^set_tempo\((\d+(?:\.\d+)?)\)$/.exec(tempo.command)?.[1] : undefined;
    if (!bpm || (source.match(new RegExp(`(?<![\\d.])${escapeRegex(bpm)}(?![\\d.]*\\d)`, 'g')) ?? []).length !== 1) continue;
    for (const item of commands) {
      const match = /^(\w+)\((.+)\)$/.exec(item.command);
      const params = match && executorCatalog().get(item.pluginId)?.get(match[1])?.params;
      if (!match || params?.length !== 1 || !['prompt', 'text'].includes(params[0])) continue;
      const text = plain(match[2]), at = lower.indexOf(text.toLowerCase());
      if (at < 0) continue;
      const inside = new RegExp(`(?<![\\d.])${escapeRegex(bpm)}(?![\\d.]*\\d)`).test(text);
      const tail = inside ? '' : new RegExp(`^\\s*(?:(?:bei|mit|in|at|with|@)\\s*)?${escapeRegex(bpm)}(?:\\s*bpm)?(?![\\w.]*\\w)`, 'i').exec(source.slice(at + text.length))?.[0];
      if (tail === undefined) continue;
      const whole = source.slice(at, at + text.length) + tail;
      if (whole.length > MAX_TEXT_ARG) continue;
      commands = commands.filter((other) => other !== tempo)
        .map((other) => (other === item ? { pluginId: item.pluginId, command: `${match[1]}(${whole})` } : other));
      repairs.push(`Tempo ${bpm} gehört zum Text von ${item.pluginId}.${match[1]}, kein eigener Tempo-Befehl`);
      break;
    }
  }
  return commands === validation.commands ? validation : { ...validation, commands, repairs, json: canonicalJson(commands) };
}

/** Ergebnis eines Executor-Laufs. */
export interface ExecutorResult extends ExecutorValidation {
  /** Anzahl Modellaufrufe (1 oder 2). */
  attempts: number;
  provider?: string;
  model?: string;
  /** Rohantwort des letzten Versuchs (Diagnose; NIE ausgeführt). */
  raw: string;
}

type ExecutorCompleteFn = (req: LlmRequest) => Promise<LlmCompletion>;

/**
 * Der DAW-Executor. `complete` ist injizierbar (Tests: deterministisches
 * Mock-Modell; Server: `llmRouter.complete`).
 */
export class DawExecutor {
  constructor(
    private readonly complete: ExecutorCompleteFn,
    private readonly options: { maxAttempts?: number; timeoutMs?: number } = {},
  ) {}

  async run(task: string): Promise<ExecutorResult> {
    const clean = String(task ?? '').trim();
    if (!clean) {
      return { ...validateExecutorOutput(''), attempts: 0, raw: '' };
    }
    const maxAttempts = Math.max(1, Math.min(3, this.options.maxAttempts ?? 2));
    const schema = pluginCommandJsonSchema();
    let last: ExecutorResult = { ...validateExecutorOutput(''), attempts: 0, raw: '' };
    let correction: string[] | undefined;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let completion: LlmCompletion;
      try {
        completion = await this.complete({
          prompt: buildExecutorPrompt(clean, correction),
          execution: 'daw-commands',
          task: clean,
          // `simple` → Executor-Modell (qwen3-4b) im LlmRouter.
          complexity: 'simple',
          maxTokens: 256,
          temperature: 0,
          reasoningEffort: 'low',
          jsonSchema: schema,
          ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
        });
      } catch (error) {
        const reason = error instanceof SimulationQuestionError ? error.message : `Modellaufruf fehlgeschlagen: ${publicReason(error)}`;
        return { ok: false, commands: [], errors: [reason], repairs: [], json: canonicalJson([]), attempts: attempt, raw: '' };
      }
      const validation = keepTempoInText(clean, validateExecutorOutput(completion.text));
      last = { ...validation, attempts: attempt, provider: completion.provider, model: completion.model, raw: completion.text };
      if (validation.ok) return last;
      correction = validation.errors;
    }
    // Reject: teilweise gültige Listen werden NICHT ausgeführt (kein halber Plan).
    return { ...last, ok: false, commands: [], json: canonicalJson([]) };
  }
}
