/**
 * TODO 3.5: Master-Lautstärke aus EINER Quelle – dem Session-Stand.
 *
 * Zwei fachlich getrennte Regler:
 * - Pult-Master-Fader (mixerMONK `desk.master`, linear 0..1,5, Pioneer-DJM „Main LEVEL“):
 *   MIDI `master.volume`, MixerPluginAdapter `masterGain`, Sprachbefehl „mixer gain“.
 * - masterMONK-Gain (`master.backendMain.gain`, linear 0..2, wirksam nur bei aktivem masterMONK):
 *   masterMONK-Overlay „MAIN-OUT“, MasterPluginAdapter `masterVolumeDb`.
 *
 * Beide werden nur in den Session-Stand geschrieben (der Store schreibt nur für Halter bzw.
 * gültige Delegation). Backend-Main und Monitor folgen über die gemeinsame Stufe
 * `mainOutputGain` (`src/core/dsp/backendMainMasterGain.ts`); es gibt keine lokale
 * Sonderwirkung auf die Monitor-Summe.
 *
 * Ohne Abhängigkeiten (Socket/Store), damit Plugin-Adapter es importieren können; der
 * eigentliche Schreiber wird von `src/utils/pluginSettings.ts` eingesetzt.
 */
import { DESK_MASTER_MAX } from '../mixer/deskChannel';

export interface MasterLevelWriter {
  /** Pult-Master-Fader `desk.master` (bereits geklemmt). */
  deskMaster(level: number): void;
  /** masterMONK-Gain `backendMain.gain` (linear, bereits geklemmt). */
  masterGain(gain: number): void;
}

let writer: MasterLevelWriter | null = null;

export function setMasterLevelWriter(next: MasterLevelWriter | null): void {
  writer = next;
}

/** masterMONK-Gain-Obergrenze wie `backendMainMasterGain` (linear 2 ≈ +6 dB). */
export const MASTER_GAIN_MAX = 2;

export function clampDeskMaster(value: number): number | null {
  return Number.isFinite(value) ? Math.max(0, Math.min(DESK_MASTER_MAX, value)) : null;
}

export function masterGainFromDb(db: number): number | null {
  if (Number.isNaN(db)) return null;
  if (db === -Infinity) return 0;
  return Math.max(0, Math.min(MASTER_GAIN_MAX, Math.pow(10, Math.max(-120, Math.min(12, db)) / 20)));
}

export function masterGainToDb(gain: number): number {
  return gain > 0 ? 20 * Math.log10(gain) : -Infinity;
}

/** Pult-Master-Fader (linear) in den Session-Stand. `false` bei ungültigem Wert. */
export function requestDeskMasterLevel(value: number): boolean {
  const v = clampDeskMaster(value);
  if (v === null) return false;
  writer?.deskMaster(v);
  return true;
}

/** Pult-Master-Fader aus einer dB-Angabe (Sprachbefehl „mixer gain“). */
export function requestDeskMasterLevelDb(db: number): boolean {
  if (!Number.isFinite(db) && db !== -Infinity) return false;
  return requestDeskMasterLevel(db === -Infinity ? 0 : Math.pow(10, db / 20));
}

/** masterMONK-Gain aus dB in den Session-Stand. `false` bei ungültigem Wert. */
export function requestMasterGainDb(db: number): boolean {
  const g = masterGainFromDb(db);
  if (g === null) return false;
  writer?.masterGain(g);
  return true;
}
