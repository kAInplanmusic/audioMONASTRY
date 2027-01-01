/** Lease-Lock-Datensatz (In-Memory). */
export interface LeaseLock {
  objectId: string;
  ownerId: string;
  /** Unix-ms, bis wann die Lease gilt. */
  leaseUntil: number;
  /** Anzahl der Heartbeats (Renewals) – für Monitoring. */
  renewals: number;
  /** Zeitstempel des letzten Heartbeats (für Mindest-Intervall L-3). */
  lastRenewalAt: number;
  /** Fencing-Token: monoton steigend pro Lock-Acquisition (Split-Brain-Schutz). */
  fence: number;
}

/** Lease-basierter Lock-Manager (In-Memory). */
export class LockManager {
  private locks = new Map<string, LeaseLock>();

  /** Minimaler Abstand zwischen zwei Heartbeats (ms). Default: 30s bei 60s TTL. */
  private minHeartbeatIntervalMs: number;

  constructor(options: { minHeartbeatIntervalMs?: number } = {}) {
    this.minHeartbeatIntervalMs = options.minHeartbeatIntervalMs ?? 30_000;
  }

  /**
   * Sperrt ein Objekt. Liefert `true`, wenn der Besitzer die Sperre hält
   * (neu, erneuert oder Lease übernommen, weil die alte abgelaufen war).
   */
  acquire(objectId: string, ownerId: string, leaseMs: number, now = Date.now()): { ok: boolean; lockedBy?: string } {
    if (leaseMs <= 0) return { ok: false, lockedBy: undefined };
    const existing = this.locks.get(objectId);

    // Gleicher Besitzer → Heartbeat-Verlängerung.
    if (existing && existing.ownerId === ownerId) {
      // L-3: Heartbeat-Intervall erzwingen - nur verlängern wenn Mindestabstand gewahrt
      const timeSinceLastRenewal = now - existing.lastRenewalAt;
      if (timeSinceLastRenewal < this.minHeartbeatIntervalMs) {
        // Zu früh für Heartbeat - Lease nicht verlängern, aber true zurückgeben
        // da Besitzer die Sperre hält
        return { ok: true, lockedBy: ownerId };
      }
      existing.leaseUntil = now + leaseMs;
      existing.renewals += 1;
      existing.lastRenewalAt = now;
      existing.fence += 1;
      return { ok: true, lockedBy: ownerId };
    }

    // Abgelaufene Lease → automatisch freigeben und neu vergeben (kein Deadlock).
    if (existing && existing.leaseUntil > now) {
      return { ok: false, lockedBy: existing.ownerId }; // aktiv von anderem Besitzer gehalten
    }

    this.locks.set(objectId, {
      objectId,
      ownerId,
      leaseUntil: now + leaseMs,
      renewals: 0,
      lastRenewalAt: now,
      fence: 1,
    });
    return { ok: true, lockedBy: ownerId };
  }

  /** Heartbeat: verlängert eine bestehende Lease desselben Besitzers. */
  renew(objectId: string, ownerId: string, leaseMs: number, now = Date.now()): { ok: boolean; lockedBy?: string } {
    const existing = this.locks.get(objectId);
    if (!existing || existing.ownerId !== ownerId) return { ok: false, lockedBy: undefined };
    
    // L-3: Heartbeat-Intervall erzwingen
    const timeSinceLastRenewal = now - existing.lastRenewalAt;
    if (timeSinceLastRenewal < this.minHeartbeatIntervalMs) {
      return { ok: false, lockedBy: undefined }; // Zu früh für Heartbeat
    }
    
    if (existing.leaseUntil <= now) {
      // Lease war abgelaufen → Freigabe und Neu-Vergabe an den Heartbeat-Sender.
      this.locks.delete(objectId);
      return this.acquire(objectId, ownerId, leaseMs, now);
    }
    existing.leaseUntil = now + leaseMs;
    existing.renewals += 1;
    existing.lastRenewalAt = now;
    existing.fence += 1;
    return { ok: true, lockedBy: ownerId };
  }

  /** Gibt eine Sperre frei (nur der Besitzer darf das). */
  release(objectId: string, ownerId: string, now = Date.now()): { ok: boolean; fence: number } {
    const existing = this.locks.get(objectId);
    if (!existing) return { ok: true, fence: 0 }; // bereits frei
    if (existing.ownerId !== ownerId && existing.leaseUntil > now) return { ok: false, fence: existing.fence }; // Fremdfreigabe ist ausgeschlossen
    this.locks.delete(objectId);
    return { ok: true, fence: existing.fence };
  }

  /** Ist das Objekt aktuell gesperrt? (gibt abgelaufene Leases frei) */
  isLocked(objectId: string, now = Date.now()): boolean {
    const existing = this.locks.get(objectId);
    if (!existing) return false;
    if (existing.leaseUntil <= now) {
      this.locks.delete(objectId);
      return false;
    }
    return true;
  }

  /** Gibt den aktuellen Besitzer zurueck, oder null, wenn keine gueltige Lease existiert. */
  ownerOf(objectId: string, now = Date.now()): string | null {
    const existing = this.locks.get(objectId);
    if (!existing) return null;
    if (existing.leaseUntil <= now) {
      this.locks.delete(objectId);
      return null;
    }
    return existing.ownerId;
  }

  /** Entfernt abgelaufene Leases und gibt die Anzahl der entfernten zurueck. */
  expireAll(now = Date.now()): number {
    let removed = 0;
    for (const [key, lock] of this.locks.entries()) {
      if (lock.leaseUntil <= now) {
        this.locks.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  /** Schnappschuss aller aktuellen Locks (bereinigt zuerst abgelaufene). */
  snapshot(now = Date.now()): LeaseLock[] {
    this.expireAll(now);
    return [...this.locks.values()].map((l) => ({ ...l }));
  }

  /** Rohe Lock-Liste OHNE Ablauf-Filter (COLLAB-P0-001: Sweep/Backup). */
  all(): LeaseLock[] {
    return [...this.locks.values()].map((l) => ({ ...l }));
  }

  /**
   * Übernimmt Locks aus einem serialisierten Zustand (COLLAB-P0-001:
   * Redis-/Backup-Recovery). Ungültige Einträge werden übersprungen.
   */
  restore(locks: readonly LeaseLock[]): void {
    this.locks.clear();
    if (!Array.isArray(locks)) return;
    for (const lock of locks) {
      if (!lock || typeof lock.objectId !== 'string' || typeof lock.ownerId !== 'string') continue;
      this.locks.set(lock.objectId, {
        objectId: lock.objectId,
        ownerId: lock.ownerId,
        leaseUntil: Number.isFinite(lock.leaseUntil) ? lock.leaseUntil : 0,
        renewals: Number.isFinite(lock.renewals) ? lock.renewals : 0,
        lastRenewalAt: Number.isFinite(lock.lastRenewalAt) ? lock.lastRenewalAt : 0,
        fence: Number.isFinite(lock.fence) ? lock.fence : 0,
      });
    }
  }

  /** Anzahl aktiver Locks. */
  get size(): number {
    return this.locks.size;
  }
}