import type { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import type { PluginDelegationAuthority } from './pluginDelegation';
import type { MainProcessorSnapshot } from './backendMainProcessors';
import { masterMainParameters } from '../src/core/dsp/loudnessFollow';
import { mainProcessorActive } from '../src/core/audio/monitorSendState';
import { deskChannelValues, deskMasterLevel } from '../src/core/mixer/deskChannel';
import { toEqBandQs, toEqBandValues } from '../shared/eqBands';
import { DESK_SOURCES, busOfSource, deskBuses, deskInputs, titleBus } from '../src/core/mixer/deskInputs';

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const num = (v: unknown, fallback: number): number => typeof v === 'number' && Number.isFinite(v) ? v : fallback;

/**
 * TODO 2.1: mixerMONK-Pult (`desk`, nur der Mixer-Halter schreibt per `setPluginSettings`) →
 * Kanalparameter des Backend-Main. Welche Quelle auf welchem Kanal liegt, wählt der Halter frei
 * (`src/core/mixer/deskInputs.ts`); eine Quelle ohne Kanal ist nicht im Mix (Gain 0).
 * Gain wie `effectiveGain` im Pult (Fader·Trim·Crossfader, Mute/Solo); Pan; DJ-Filter; Makro 1.
 */
export interface MixerDeskParameters {
  sources: Record<string, Record<string, unknown>>;
  masterFilter: number;
  /** Makro 2 (Pegel der Pult-Sends 0..1) und 3 (Build-up 0..1); FX LOCK friert beide im Backend-Main ein. */
  fxMacro: number;
  buildMacro: number;
  fxLock: boolean;
  /** TODO 3.5 (c): Pult-Master-Fader (Main-Pegel, linear 0..1,5). */
  masterLevel: number;
}

export function mixerDeskParameters(desk: unknown): MixerDeskParameters | null {
  const d = rec(desk);
  if (!Array.isArray(d.channels)) return null;
  const sources: Record<string, Record<string, unknown>> = {};
  const buses = deskBuses(desk);
  for (const id of DESK_SOURCES) {
    const i = buses.indexOf(busOfSource(id));
    if (i < 0) { sources[id] = { gain: 0 }; continue; }
    if (i >= d.channels.length) continue;
    // Gleiche Rechnung wie der lokale Monitor (`src/core/mixer/deskChannel.ts`).
    // Pult-Send (0..1) post-fader, getrennt von anderen `sendEffect`; Makro 2 skaliert nur ihn.
    const v = deskChannelValues(d, i);
    sources[id] = { gain: v.gain, pan: v.pan, filter: v.filter, deskSend: v.send, hi: v.hi, mid: v.mid, low: v.low };
  }
  const macros = rec(d.macros);
  return { sources, masterFilter: num(macros.flt, 0), fxMacro: num(macros.fx, 0), buildMacro: num(macros.build, 0), fxLock: d.fxLock === true, masterLevel: deskMasterLevel(d.master) };
}

/**
 * Mixer-Halter, wenn auf dem Bus dieser Quelle gerade ein Titel liegt: Dann liefert NUR sein
 * Gerät den Bus an den Backend-Main – auch wenn jemand das Plugin hält oder eingeschaltet hat
 * (es liegt dann auf keinem Kanal und wäre sonst im Kanalzug des Titels zu hören). Für dropMONK
 * gilt das immer, solange es an ist. Sonst null.
 */
export function deskTitleContributor(session: AuthoritativeSession, pluginId: string): string | null {
  const id = DESK_SOURCES.find((x) => x === pluginId);
  if (!id) return null;
  const snapshot = session.snapshot();
  const inputs = deskInputs(rec(snapshot.pluginSettings.mixer?.settings).desk);
  if (inputs.some((v) => titleBus(v) === busOfSource(id))) return session.lockOwner('mixer') ?? null;
  // Drops spielt nur das Pult des DJ (Betreiber 2026-12-29): ohne sein Ja kommt nichts in den Main.
  return id === 'drop' && (snapshot.modules.drop?.state ?? 'OFF') !== 'OFF' ? session.lockOwner('mixer') ?? '' : null;
}

export const MAIN_PROCESSOR_IDS = ['eq', 'dsp', 'effect', 'spatial', 'mixer', 'master'] as const;

/** Reads existing authoritative decisions. It neither issues grants nor changes locks. */
export function mainProcessorSnapshot(session: AuthoritativeSession, delegations: PluginDelegationAuthority): MainProcessorSnapshot {
  const snapshot = session.snapshot();
  return Object.fromEntries(MAIN_PROCESSOR_IDS.map(id => {
    const module = snapshot.modules[id];
    const owner = session.lockOwner(id);
    const grant = module?.state === 'AUTO_AI' ? delegations.get(id) : null;
    const delegated = Boolean(grant && delegations.valid(grant, grant.delegatedBy, id));
    // R16 §P4: masterMONK is authorized by its own holder or its own delegation.
    // The mixerMONK keeps its Main-Out invariant, but no longer gates Mastering.
    const all = snapshot.pluginSettings[id]?.settings;
    // masterMONK: dazu das Lautheitsziel des Racks (`masterMe`), dieselbe Auswertung wie im Monitor.
    const saved = id === 'master' ? masterMainParameters(all) : all?.backendMain;
    let parameters: Record<string, unknown> = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
    // TODO 2.4 C2 Rest: eqMONK ist der Haupt-EQ der PA. Seine Session-Settings (nur Halter
    // bzw. gültige R5-Delegation schreiben, `setPluginSettings`) speisen den 10-Band-EQ
    // auf der fertigen Backend-Summe. masterMONK liefert keine EQ-Felder mehr.
    if (id === 'eq' && all) parameters = { ...parameters, main: {
      bands: toEqBandValues(all.gains, 0), qs: toEqBandQs(all.qs), preampDb: all.preampDb, safeStartDb: all.safeStartDb, types: all.types, slopes: all.slopes, channels: all.channels, power: all.power, design: all.design,
    } };
    // Betreiber 2026-12-29: dspMONK-Kette (`suite`) auf der Hauptsumme.
    if (id === 'dsp' && all?.suite) parameters = { ...parameters, suite: all.suite };
    if (id === 'mixer') {
      const desk = mixerDeskParameters(all?.desk);
      if (desk) {
        const sources: Record<string, unknown> = { ...rec(parameters.sources) };
        for (const [src, values] of Object.entries(desk.sources)) sources[src] = { ...rec(sources[src]), ...values };
        parameters = { ...parameters, sources, masterFilter: desk.masterFilter,
          fxMacro: desk.fxMacro, buildMacro: desk.buildMacro, fxLock: desk.fxLock, masterLevel: desk.masterLevel };
      }
    }
    return [id, { active: mainProcessorActive(id, module?.state, owner, delegated), parameters,
      epoch: `${module?.revision ?? 0}:${owner ?? ''}:${grant?.generationId ?? ''}` }];
  }));
}
