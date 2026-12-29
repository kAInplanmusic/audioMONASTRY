/**
 * Plugin-Stand für den Offline-Bounce (`audio/pluginChainBounce.ts`).
 *
 * Der Bounce erzeugt eigene Adapter-Instanzen. Damit der Export dem Gehörten
 * entspricht, bekommen sie per `restore()` denselben Parameterstand, den die
 * Live-Adapter erhalten. Quelle der Wahrheit sind die **Session-Plugin-Settings**
 * (`readPluginSettings`, Server-Session) – nicht die UI-Adapter-Instanz (die nur
 * beim Halter beschrieben wird) und nie Browser-Speicher.
 *
 * Verdrahtet: masterMONK `limiter_threshold`, `strength`, `target_loudness` und die Rack-Werte
 * Input, Low Cut, Tilt, Attack, Release (dieselbe Auflösung
 * wie `MasterRack`: gespeicherte Werte über dem aktiven Preset) und eqMONK
 * (12 SSOT-Gains/Q + `power`, wie `EQPluginTerminal` sie speichert). Weitere
 * Adapter kommen hinzu, sobald ihre Rack-Parameter den Adapter erreichen.
 */
import { MASTERING_PRESETS } from '../data/masteringPresets';
import { MASTER_RACK_PARAMS } from '../core/dsp/masterTone';
import { applyMasterProfile, masterProfileKey, type MasterProfileKey } from './masterProfiles';
import { readPluginSettings } from '../utils/pluginSettings';
import { EQ_BANDS, EQ_BAND_COUNT, isEqBandType, resolveEqDesign, sanitizeEqChannelMode, sanitizeEqPreampDb, sanitizeEqSlope, toEqBandValues } from '../../shared/eqBands';
import { EQ_CHANNEL_PARAMS, EQ_DESIGN_PARAM, EQ_GAIN_PARAMS, EQ_Q_PARAMS, EQ_SLOPE_PARAMS, EQ_TYPE_PARAMS } from './adapters/EqPluginAdapter';
import type { PluginSnapshot } from './plugin_interface';

type PluginState = PluginSnapshot['state'];

export type MasterPresetKey = keyof typeof MASTERING_PRESETS;
export type MasterMe = (typeof MASTERING_PRESETS)[MasterPresetKey]['master_me'];
export type MasterToneShift = (typeof MASTERING_PRESETS)[MasterPresetKey]['tone_shift'];
export type MasterRaw = { activePreset?: unknown; masterMe?: unknown; toneShift?: unknown; targetProfile?: unknown };

/** Rack-Werte, die der Master-Adapter (Bounce) auswertet. */
export const MASTER_ADAPTER_PARAMS = ['limiter_threshold', 'strength', 'target_loudness', ...MASTER_RACK_PARAMS] as const;

const FIRST = Object.keys(MASTERING_PRESETS)[0] as MasterPresetKey;

/** Session-Stand von masterMONK → Preset, Mastering-Werte, Klangbild (gleiche Regeln wie das Rack). */
export function resolveMasterSettings(raw: MasterRaw | null): { preset: MasterPresetKey; me: MasterMe; tone: MasterToneShift; saved: boolean; profile: MasterProfileKey } {
  const preset = typeof raw?.activePreset === 'string' && raw.activePreset in MASTERING_PRESETS ? (raw.activePreset as MasterPresetKey) : FIRST;
  const base = MASTERING_PRESETS[preset];
  const stored = raw?.masterMe && typeof raw.masterMe === 'object' ? { ...base.master_me, ...(raw.masterMe as object) } as MasterMe : base.master_me;
  // TODO J6: Zielprofil (Streaming/Club) bestimmt Ziel-Lautheit und Ceiling; fehlend = Eigenes.
  const profile = masterProfileKey(raw?.targetProfile);
  const me = applyMasterProfile(stored, profile);
  const tone = raw?.toneShift && typeof raw.toneShift === 'object' && Array.isArray((raw.toneShift as { bands?: unknown }).bands)
    ? (raw.toneShift as MasterToneShift) : base.tone_shift;
  return { preset, me, tone, saved: !!raw, profile };
}

/** `loudness_follow` aus dem Session-Stand (nicht Teil der Presets, Vorgabe aus). */
export function masterLoudnessFollow(me: unknown): boolean {
  const v = (me as Record<string, unknown> | null)?.loudness_follow;
  return v === true || v === 1;
}

/**
 * Snapshot für den Bounce-masterMONK aus dem Session-Stand. Ohne gespeicherten
 * Stand `null` → der Bounce bleibt bei den Adapter-Vorgaben.
 */
export function masterBounceSnapshot(raw: MasterRaw | null, state: PluginState = 'PRO'): PluginSnapshot | null {
  if (!raw) return null;
  const { me } = resolveMasterSettings(raw);
  const parameters: Record<string, number> = {};
  for (const name of MASTER_ADAPTER_PARAMS) {
    const value = (me as Record<string, unknown>)[name];
    if (typeof value === 'number' && Number.isFinite(value)) parameters[name] = value;
  }
  // Opt-in-Lautheitsangleichung (Vorgabe aus) – ohne sie wirkt target_loudness nicht.
  parameters.loudness_follow = masterLoudnessFollow(me) ? 1 : 0;
  return { pluginId: 'master', state, parameters };
}

export type EqRaw = { gains?: unknown; qs?: unknown; power?: unknown; preampDb?: unknown; types?: unknown; slopes?: unknown; channels?: unknown; design?: unknown };

/**
 * Snapshot für den Bounce-eqMONK aus dem Session-Stand (`writePluginSettings('eq', …)`).
 * Ohne gespeicherten Stand `null`. Gespeicherte 36er-Stände werden wie im
 * Terminal über `toEqBandValues` auf die 12 Bänder abgebildet.
 */
export function eqBounceSnapshot(raw: EqRaw | null, state: PluginState = 'PRO'): PluginSnapshot | null {
  if (!raw) return null;
  const gains = toEqBandValues(raw.gains, 0);
  const qs = toEqBandValues(raw.qs, Number.NaN);
  const parameters: Record<string, number | boolean | string> = { power: raw.power !== false, preamp: sanitizeEqPreampDb(raw.preampDb) };
  // TODO 2.4 C4: Standard matched; nur gespeichertes `'rbj'` bleibt RBJ.
  parameters[EQ_DESIGN_PARAM] = resolveEqDesign(raw.design);
  // TODO 2.4 C2: Typ/Steilheit je Band nur, wenn gespeichert (12 Einträge).
  const types = Array.isArray(raw.types) && raw.types.length === EQ_BAND_COUNT ? raw.types : null;
  const slopes = Array.isArray(raw.slopes) && raw.slopes.length === EQ_BAND_COUNT ? raw.slopes : null;
  // TODO 2.4 C3: Kanalmodus je Band nur, wenn gespeichert (12 Einträge).
  const channels = Array.isArray(raw.channels) && raw.channels.length === EQ_BAND_COUNT ? raw.channels : null;
  EQ_BANDS.forEach((band, i) => {
    parameters[EQ_GAIN_PARAMS[i]] = gains[i];
    parameters[EQ_Q_PARAMS[i]] = Number.isFinite(qs[i]) && qs[i] > 0 ? qs[i] : band.q;
    if (types) parameters[EQ_TYPE_PARAMS[i]] = isEqBandType(types[i]) ? types[i] : band.type;
    if (slopes) parameters[EQ_SLOPE_PARAMS[i]] = sanitizeEqSlope(slopes[i]);
    if (channels) parameters[EQ_CHANNEL_PARAMS[i]] = sanitizeEqChannelMode(channels[i]);
  });
  return { pluginId: 'eq', state, parameters };
}

type SettingsReader = (pluginId: string) => unknown;

/**
 * Session-Modulzustand (zentraler Plugin-Modus, `ModuleStateContext`) → Adapter-Zustand.
 * Aus → OFF (transparenter Bypass), An/KI → PRO; fehlend = An (bisheriges Verhalten).
 */
function bounceStateFromModuleState(moduleState: string | undefined): PluginState {
  return moduleState === 'OFF' ? 'OFF' : 'PRO';
}

/**
 * Alle verdrahteten Bounce-Snapshots aus den Session-Plugin-Settings.
 * `moduleStates` = zentraler Plugin-Modus-Stand der Session (gleiche Quelle wie das Rack).
 */
export function sessionBounceSnapshots(
  read: SettingsReader = (id) => readPluginSettings(id),
  moduleStates: Readonly<Record<string, string | undefined>> = {},
): PluginSnapshot[] {
  const snapshots: PluginSnapshot[] = [];
  const master = masterBounceSnapshot((read('master') as MasterRaw | null) ?? null, bounceStateFromModuleState(moduleStates.master));
  if (master) snapshots.push(master);
  const eq = eqBounceSnapshot((read('eq') as EqRaw | null) ?? null, bounceStateFromModuleState(moduleStates.eq));
  if (eq) snapshots.push(eq);
  return snapshots;
}
