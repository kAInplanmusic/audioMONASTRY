import { randomUUID } from 'node:crypto';
import { resolveCanonicalPluginId } from '../src/plugins/legacyAliases';
import { PLUGIN_AI_ROLE, type PluginDelegation } from '../src/core/session/pluginDelegation';
import type { AuthoritativeSession } from '../src/core/session/authoritativeSession';

/** One coordinator owns both transactions. Redis/multi-coordinator operation is
 * explicitly denied until a distributed atomic delegation store is configured.
 * Delegations are intentionally not restored across process/session restarts.
 */
export class PluginDelegationAuthority {
  private records = new Map<string, PluginDelegation>();
  onChange: (pluginId: string, reason: string) => void = () => {};
  /** Additional synchronous listeners (authorization caches); independent of `onChange`. */
  private readonly listeners = new Set<(pluginId: string, reason: string) => void>();
  subscribe(listener: (pluginId: string, reason: string) => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private changed(pluginId: string, reason: string): void {
    for (const listener of [...this.listeners]) { try { listener(pluginId, reason); } catch { /* notification only */ } }
    this.onChange(pluginId, reason);
  }
  constructor(private session: () => AuthoritativeSession, private singleCoordinator: () => boolean) {}
  start(pluginId: string, actorId: string, ttlMs = 600000, now = Date.now()): PluginDelegation {
    if (!this.singleCoordinator()) throw new Error('Shared lock backend requires an atomic shared delegation store');
    if (!actorId || resolveCanonicalPluginId(pluginId) !== pluginId || !PLUGIN_AI_ROLE[pluginId]) throw new Error('Invalid delegation target');
    const session = this.session();
    if (session.lockOwner(pluginId, now) !== actorId) throw new Error('Only the current holder can delegate');
    if (pluginId === 'mixer' && session.lockOwner('mixer', now) !== actorId) throw new Error('Main-out holder required');
    if (!Number.isFinite(ttlMs) || ttlMs < 1000 || ttlMs > 3600000) throw new Error('Invalid delegation lifetime');
    this.revoke(pluginId, 'replaced');
    const record: PluginDelegation = { pluginId, delegatedBy: actorId, aiRole: PLUGIN_AI_ROLE[pluginId],
      generationId: randomUUID(), issuedAt: now, expiresAt: now + ttlMs };
    const changed = session.applyEvent({ id: randomUUID(), type: 'plugin-state', senderUserId: actorId, pluginId, state: 'AUTO_AI' }, now);
    if (!changed.accepted || !session.releaseLock(pluginId, actorId, now)) throw new Error('Delegation transaction rejected');
    this.records.set(pluginId, record);
    this.changed(pluginId, 'started');
    return { ...record };
  }
  get(pluginId: string): PluginDelegation | null {
    const record = this.records.get(pluginId);
    return record && this.valid(record, record.delegatedBy, pluginId) ? { ...record } : null;
  }
  valid(proof: Pick<PluginDelegation, 'pluginId' | 'generationId'> | null | undefined, actorId: string, target: string, now = Date.now()): boolean {
    if (!proof || !proof.generationId || proof.pluginId !== target || resolveCanonicalPluginId(target) !== target) return false;
    const record = this.records.get(target);
    if (!record || record.generationId !== proof.generationId || record.delegatedBy !== actorId) return false;
    const session = this.session();
    if (!this.singleCoordinator() || record.expiresAt <= now || session.lockOwner(target, now)
      || (target === 'mixer' && session.lockOwner('mixer', now) !== actorId)
      || session.snapshot(now).modules[target]?.state !== 'AUTO_AI') {
      this.revoke(target, 'expired-or-revoked'); return false;
    }
    return true;
  }
  all(): PluginDelegation[] { return [...this.records.keys()].flatMap(id => { const record = this.get(id); return record ? [record] : []; }); }
  revoke(pluginId: string, reason = 'revoked'): boolean {
    const record = this.records.get(pluginId); if (!record) return false;
    this.records.delete(pluginId);
    const session = this.session();
    if (session.snapshot().modules[pluginId]?.state === 'AUTO_AI') session.applyEvent({
      id: randomUUID(), type: 'plugin-state', senderUserId: session.lockOwner(pluginId) ?? record.delegatedBy, pluginId, state: 'OFF',
    });
    this.changed(pluginId, reason); return true;
  }
  /**
   * KI-Fehler (Betreiber 2026-12-21): das Plugin bleibt mit seinem letzten Stand an und geht an
   * den zurück, der es der KI gegeben hat. So springt der Klang nicht und niemand läuft ohne Halter.
   */
  handBack(proof: Pick<PluginDelegation, 'pluginId' | 'generationId'>, actorId: string, now = Date.now()): boolean {
    const { pluginId } = proof;
    if (!this.valid(proof, actorId, pluginId, now)) return false;
    const session = this.session();
    if (!session.acquireLock(pluginId, actorId, now).ok) return false;
    this.records.delete(pluginId);
    const applied = session.applyEvent({ id: randomUUID(), type: 'plugin-state', senderUserId: actorId, pluginId, state: 'PRO' }, now);
    if (!applied.accepted) {
      session.applyEvent({ id: randomUUID(), type: 'plugin-state', senderUserId: actorId, pluginId, state: 'OFF' }, now);
      session.releaseLock(pluginId, actorId, now);
    }
    this.changed(pluginId, 'handed-back');
    return applied.accepted;
  }
  /** Läuft für diesen Nutzer gerade eine KI-Delegation? */
  heldBy(actorId: string): boolean { return this.all().some((record) => record.delegatedBy === actorId); }
  revokeUser(actorId: string): void { for (const record of [...this.records.values()]) if (record.delegatedBy === actorId) this.revoke(record.pluginId, 'actor-left'); }
  clear(): void { for (const id of [...this.records.keys()]) this.revoke(id, 'session-ended'); }
}
