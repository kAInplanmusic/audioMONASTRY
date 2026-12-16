/**
 * Plugin-Preset als Datei (STORE-P1-001, Betreiber 2026-10-12)
 * =============================================================
 * Ausnahme von „Nichts auf den Geräten" (AGENTS.md §2.2): eigene Presets
 * dürfen ausdrücklich per Nutzeraktion als Datei exportiert und wieder
 * importiert werden. Die Quelle der Wahrheit bleibt der Plugin-Stand in der
 * Session (pluginSettingsSync.ts): der Import schreibt über genau diesen Pfad
 * und nur, wenn der Nutzer das Plugin hält (zentraler Lock).
 *
 * Diese Datei ist rein (kein Browser, kein Socket) und damit testbar.
 * Datei-Dialoge/Downloads liegen ausschließlich in src/utils/userExport.ts.
 */
import { z } from 'zod';
import { MAX_PLUGIN_SETTINGS_CHARS } from './authoritativeSession';
import { resolveCanonicalPluginId } from '../../plugins/legacyAliases';
import type { PluginSettings } from './pluginSettingsSync';
import { validateRoomStrict } from '../spatial/v2/roomFormat';
import { normalizeRoomSetup, withRoomRevision } from '../spatial/v2/roomSetup';

export const PLUGIN_PRESET_FORMAT = 'audiomonastry.plugin-preset';
export const PLUGIN_PRESET_SCHEMA_VERSION = 1;
/** Obergrenze für die Datei selbst (Stand + Hülle), vor dem JSON-Parse geprüft. */
export const MAX_PLUGIN_PRESET_FILE_CHARS = MAX_PLUGIN_SETTINGS_CHARS + 4 * 1024;

const settingsSchema = z.record(z.string(), z.unknown());

const pluginPresetFileSchema = z.object({
  format: z.literal(PLUGIN_PRESET_FORMAT),
  schemaVersion: z.number().int().positive(),
  pluginId: z.string().min(1).max(64),
  name: z.string().max(120).optional(),
  exportedAt: z.string().max(64).optional(),
  settings: settingsSchema,
});

export type PluginPresetFile = z.infer<typeof pluginPresetFileSchema>;

type PresetImportError =
  | 'TOO_LARGE'
  | 'INVALID_JSON'
  | 'INVALID_SCHEMA'
  | 'UNSUPPORTED_VERSION'
  | 'WRONG_PLUGIN'
  | 'NOT_HOLDER';

export type PresetParseResult =
  | { ok: true; preset: PluginPresetFile; message: string }
  | { ok: false; error: PresetImportError; message: string };

/** Schlüssel, die beim Kopieren in ein Objekt den Prototyp verändern können. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Tiefste erlaubte Verschachtelung im Plugin-Stand (echte Stände liegen weit darunter). */
const MAX_SETTINGS_DEPTH = 32;

/** Erster unzulässiger Pfad (Prototyp-Schlüssel oder zu tief), sonst `null`. */
function unsafeSettingsPath(value: unknown, path: string, depth: number): string | null {
  if (value === null || typeof value !== 'object') return null;
  if (depth > MAX_SETTINGS_DEPTH) return `${path} (zu tief verschachtelt)`;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return `${path}.${key}`;
    const hit = unsafeSettingsPath((value as Record<string, unknown>)[key], `${path}.${key}`, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** Abschnitt im spatial-Stand mit dem Live-Raum (wie `ROOM_SECTION` im Editor). */
const SPATIAL_ROOM_SECTION = 'room';

/**
 * Plugin-spezifische Strengprüfung. spatial: der Raumstand durchläuft dieselbe
 * Prüfung wie das eigene Raum-Preset-Format (`validateRoomStrict`); ungültig
 * wird abgelehnt, nicht still normalisiert. Gültig wird der geprüfte Stand
 * übernommen (unbekannte Raumfelder verworfen, wie beim Raum-Preset-Import).
 */
function checkPluginSpecific(pluginId: string, settings: PluginSettings):
  { ok: true; settings: PluginSettings } | { ok: false; message: string } {
  if (resolveCanonicalPluginId(pluginId) !== 'spatial' || settings[SPATIAL_ROOM_SECTION] === undefined) return { ok: true, settings };
  const v = validateRoomStrict(settings[SPATIAL_ROOM_SECTION]);
  if (!v.ok) return { ok: false, message: `Raumstand ungültig: ${v.errors.slice(0, 5).join('; ')}` };
  return { ok: true, settings: { ...settings, [SPATIAL_ROOM_SECTION]: v.room } };
}

/** Gleiche Plugin-Identität, auch über Legacy-Aliase (z. B. recording → record). */
function samePluginId(a: string, b: string): boolean {
  if (a === b) return true;
  const ca = resolveCanonicalPluginId(a);
  return ca !== null && ca === resolveCanonicalPluginId(b);
}

/** Baut die Exportdatei aus dem aktuellen Session-Stand. */
export function buildPluginPresetFile(pluginId: string, settings: PluginSettings, opts: { name?: string; now?: Date } = {}): PluginPresetFile {
  return {
    format: PLUGIN_PRESET_FORMAT,
    schemaVersion: PLUGIN_PRESET_SCHEMA_VERSION,
    pluginId,
    ...(opts.name ? { name: opts.name.slice(0, 120) } : {}),
    exportedAt: (opts.now ?? new Date()).toISOString(),
    settings: JSON.parse(JSON.stringify(settings)) as PluginSettings,
  };
}

export function serializePluginPresetFile(preset: PluginPresetFile): string {
  return `${JSON.stringify(preset, null, 2)}\n`;
}

/** Dateiname ohne Pfad-/Sonderzeichen, z. B. `audiomonastry-eq-preset-2026-10-13.json`. */
export function pluginPresetFileName(pluginId: string, now: Date = new Date()): string {
  const id = pluginId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || 'plugin';
  return `audiomonastry-${id}-preset-${now.toISOString().slice(0, 10)}.json`;
}

/** Liest und prüft eine Preset-Datei für genau dieses Plugin. */
export function parsePluginPresetFile(text: string, expectedPluginId: string): PresetParseResult {
  if (typeof text !== 'string' || text.length > MAX_PLUGIN_PRESET_FILE_CHARS) {
    return { ok: false, error: 'TOO_LARGE', message: 'Preset-Datei ist zu groß.' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: 'INVALID_JSON', message: 'Keine gültige JSON-Datei.' };
  }
  // Vor dem Schema: zod kopiert Datensätze per Zuweisung, ein `__proto__`
  // würde dabei den Prototyp des Ergebnisobjekts setzen.
  const unsafe = unsafeSettingsPath(raw, 'preset', 0);
  if (unsafe) {
    return { ok: false, error: 'INVALID_SCHEMA', message: `Unzulässiger Eintrag in der Preset-Datei: ${unsafe}.` };
  }
  const parsed = pluginPresetFileSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: 'INVALID_SCHEMA', message: 'Keine audioMONASTRY-Preset-Datei (Schema stimmt nicht).' };
  }
  const preset = parsed.data;
  if (preset.schemaVersion !== PLUGIN_PRESET_SCHEMA_VERSION) {
    return { ok: false, error: 'UNSUPPORTED_VERSION', message: `Preset-Schema v${preset.schemaVersion} wird nicht unterstützt (erwartet v${PLUGIN_PRESET_SCHEMA_VERSION}).` };
  }
  if (!samePluginId(preset.pluginId, expectedPluginId)) {
    return { ok: false, error: 'WRONG_PLUGIN', message: `Preset gehört zu „${preset.pluginId}", nicht zu „${expectedPluginId}".` };
  }
  if (JSON.stringify(preset.settings).length > MAX_PLUGIN_SETTINGS_CHARS) {
    return { ok: false, error: 'TOO_LARGE', message: 'Plugin-Stand im Preset ist zu groß.' };
  }
  const specific = checkPluginSpecific(preset.pluginId, preset.settings);
  if (!specific.ok) return { ok: false, error: 'INVALID_SCHEMA', message: specific.message };
  return { ok: true, preset: { ...preset, settings: specific.settings }, message: 'Preset gültig.' };
}

export interface PresetImportTarget {
  /** Hält dieser Nutzer das Plugin (zentraler Lock)? */
  isHolder(pluginId: string): boolean;
  /** Bestehender Plugin-Settings-Pfad (PluginSettingsStore.write). */
  write(pluginId: string, settings: PluginSettings): void;
  /** Sofort an den Server senden (ausdrückliche Nutzeraktion). */
  flush(pluginId: string): void;
  /** Aktueller Session-Stand (für die Raum-Revision von spatial). */
  read?(pluginId: string): PluginSettings | null;
}

/**
 * Import: erst Lock prüfen (fremder Lock → nichts lesen, nichts schreiben),
 * dann Datei prüfen, dann über den Plugin-Settings-Pfad schreiben und sofort
 * an die Session senden.
 */
export function importPluginPresetText(text: string, pluginId: string, target: PresetImportTarget): PresetParseResult {
  if (!target.isHolder(pluginId)) {
    return { ok: false, error: 'NOT_HOLDER', message: 'Import nur für den Halter des Plugins.' };
  }
  const result = parsePluginPresetFile(text, pluginId);
  if (!result.ok) return result;
  let settings = result.preset.settings;
  const room = settings[SPATIAL_ROOM_SECTION];
  if (resolveCanonicalPluginId(pluginId) === 'spatial' && room !== undefined) {
    // Revision wie beim Raum-Preset-Import: aktueller Stand +1 (gleich = gleich).
    const current = target.read?.(pluginId)?.[SPATIAL_ROOM_SECTION];
    settings = { ...settings, [SPATIAL_ROOM_SECTION]: withRoomRevision(normalizeRoomSetup(current), room as ReturnType<typeof normalizeRoomSetup>) };
  }
  target.write(pluginId, settings);
  target.flush(pluginId);
  return result;
}
