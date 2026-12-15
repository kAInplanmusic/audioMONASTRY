/**
 * Betreiber 2026-12-15: der Master-Limiter des Backend-Main ist standardmäßig AN (auch bei
 * masterMONK OFF). Tests, die Stufen VOR dem Limiter bitgenau prüfen (EQ, Pult, Sends,
 * Transport, PCM24-Clip), schalten ihn mit diesen Helfern ausdrücklich aus – genau wie es
 * die Session nur per gespeichertem `backendMain.limiter.active: false` bei aktivem
 * masterMONK kann. Der Master-Gain bleibt dabei unverändert (inaktiver masterMONK → Gain 1).
 * Keine Toleranz wird verändert; der Limiter selbst ist in `backendMainLimiter.test.ts`,
 * `mixerDeskParity.test.ts` und `monitorBackendStages.test.ts` geprüft.
 */
import type { BackendMainProcessors, ProcessorSnapshot } from '../../server/backendMainProcessors';

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Snapshot mit ausdrücklich ausgeschaltetem Limiter, sonst unverändert. */
export function limiterOff(snapshot: ProcessorSnapshot = {}): ProcessorSnapshot {
  const master = snapshot.master;
  const parameters = master?.active ? { ...rec(master.parameters), limiter: { ...rec(rec(master.parameters).limiter), active: false } } : { limiter: { active: false } };
  return { ...snapshot, master: { active: true, parameters, epoch: master ? `${master.epoch}:limiter-off` : 'limiter-off' } };
}

/** Provider-Variante für `BackendMainMixer` / Transport. */
export const limiterOffProvider = <A extends unknown[]>(inner?: (...args: A) => ProcessorSnapshot) => (...args: A): ProcessorSnapshot => limiterOff(inner?.(...args) ?? {});

/** Patcht eine Prozessor-Instanz, sodass jeder `process`-Aufruf den Limiter ausdrücklich ausschaltet. */
export function withLimiterOff<T extends BackendMainProcessors>(p: T): T {
  const orig = p.process.bind(p);
  p.process = (sources, snapshot, frames) => orig(sources, limiterOff(snapshot), frames);
  return p;
}
