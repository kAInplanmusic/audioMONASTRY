import type { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import type { PluginDelegationAuthority } from './pluginDelegation';
import type { MainProcessorSnapshot } from './backendMainProcessors';
import { SOURCE_CHANNEL_NUMBERS } from '../src/plugins/sourceChannels';
import { mainProcessorActive } from '../src/core/audio/monitorSendState';

const CHANNEL_SOURCE: Record<number, string> = Object.fromEntries(Object.entries(SOURCE_CHANNEL_NUMBERS).map(([id, ch]) => [ch, id]));
const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const num = (v: unknown, fallback: number): number => typeof v === 'number' && Number.isFinite(v) ? v : fallback;

/**
 * TODO 2.1: mixerMONK-Pult (`desk`, nur der Mixer-Halter schreibt per `setPluginSettings`) →
 * Kanalparameter des Backend-Main. Kanal i+1 → Quell-Plugin über `SOURCE_CHANNEL_NUMBERS`.
 * Gain wie `effectiveGain` im Pult (Fader·Trim·Crossfader, Mute/Solo); Pan; DJ-Filter; Makro 1.
 */
export interface MixerDeskParameters {
  sources: Record<string, Record<string, unknown>>;
  masterFilter: number;
  /** Makro 2 (Pegel der Pult-Sends 0..1) und 3 (Build-up 0..1); FX LOCK friert beide im Backend-Main ein. */
  fxMacro: number;
  buildMacro: number;
  fxLock: boolean;
}

export function mixerDeskParameters(desk: unknown): MixerDeskParameters | null {
  const d = rec(desk);
  if (!Array.isArray(d.channels)) return null;
  const channels = d.channels.slice(0, 8).map(rec);
  const soloOn = channels.some(c => c.solo === true);
  const x = Math.max(0, Math.min(1, num(d.xfd, 0.5)));
  const xf = (side: unknown): number => {
    if (side !== 'A' && side !== 'B') return 1;
    const v = side === 'A' ? 1 - x : x;
    return d.curve === 'cut' ? (v > 0.02 ? 1 : 0) : Math.sin((v * Math.PI) / 2);
  };
  const sources: Record<string, Record<string, unknown>> = {};
  channels.forEach((c, i) => {
    const id = CHANNEL_SOURCE[i + 1];
    if (!id) return;
    const muted = c.mute === true || (soloOn && c.solo !== true);
    const gain = muted ? 0 : Math.min(1.5, Math.max(0, num(c.fader, 0.75)) * Math.pow(10, num(c.trim, 0) / 20) * xf(c.xf));
    // Pult-Send (0..1) post-fader, getrennt von anderen `sendEffect`; Makro 2 skaliert nur ihn.
    sources[id] = { gain, pan: num(c.pan, 0), filter: num(c.filter, 0), deskSend: Math.max(0, Math.min(1, num(c.send, 0))) };
  });
  const macros = rec(d.macros);
  return { sources, masterFilter: num(macros.flt, 0), fxMacro: num(macros.fx, 0), buildMacro: num(macros.build, 0), fxLock: d.fxLock === true };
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
    const saved = all?.backendMain;
    let parameters: Record<string, unknown> = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
    // TODO 2.4 C2 Rest: eqMONK ist der Haupt-EQ der PA. Seine Session-Settings (nur Halter
    // bzw. gültige R5-Delegation schreiben, `setPluginSettings`) speisen den 12-Band-EQ
    // auf der fertigen Backend-Summe. masterMONK liefert keine EQ-Felder mehr.
    if (id === 'eq' && all) parameters = { ...parameters, main: {
      bands: all.gains, qs: all.qs, preampDb: all.preampDb, safeStartDb: all.safeStartDb, types: all.types, slopes: all.slopes, channels: all.channels, power: all.power, design: all.design,
    } };
    if (id === 'mixer') {
      const desk = mixerDeskParameters(all?.desk);
      if (desk) {
        const sources: Record<string, unknown> = { ...rec(parameters.sources) };
        for (const [src, values] of Object.entries(desk.sources)) sources[src] = { ...rec(sources[src]), ...values };
        parameters = { ...parameters, sources, masterFilter: desk.masterFilter,
          fxMacro: desk.fxMacro, buildMacro: desk.buildMacro, fxLock: desk.fxLock };
      }
    }
    return [id, { active: mainProcessorActive(id, module?.state, owner, delegated), parameters,
      epoch: `${module?.revision ?? 0}:${owner ?? ''}:${grant?.generationId ?? ''}` }];
  }));
}
