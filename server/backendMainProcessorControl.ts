import type { AuthoritativeSession } from '../src/core/session/authoritativeSession';
import type { PluginDelegationAuthority } from './pluginDelegation';
import type { MainProcessorSnapshot } from './backendMainProcessors';

export const MAIN_PROCESSOR_IDS = ['eq', 'dsp', 'effect', 'spatial', 'mixer', 'master'] as const;

/** Reads existing authoritative decisions. It neither issues grants nor changes locks. */
export function mainProcessorSnapshot(session: AuthoritativeSession, delegations: PluginDelegationAuthority): MainProcessorSnapshot {
  const snapshot = session.snapshot();
  return Object.fromEntries(MAIN_PROCESSOR_IDS.map(id => {
    const module = snapshot.modules[id];
    const owner = session.lockOwner(id);
    const grant = module?.state === 'AUTO_AI' ? delegations.get(id) : null;
    const manual = Boolean(owner) && (module?.state === 'PRO' || id === 'mixer');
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
      bands: all.gains, qs: all.qs, preampDb: all.preampDb, types: all.types, slopes: all.slopes, power: all.power,
    } };
    return [id, { active: manual || delegated, parameters,
      epoch: `${module?.revision ?? 0}:${owner ?? ''}:${grant?.generationId ?? ''}` }];
  }));
}
