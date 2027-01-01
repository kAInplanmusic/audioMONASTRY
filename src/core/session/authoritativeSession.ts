/**
 * audioMONASTRY · Serverautoritativer Session-State (COLLAB-P0-001)
 * ================================================================
 * Bisher relaisierte der Server `plugin-state` nur: keine Revision, keine
 * Sequenz, kein Snapshot für Reconnects, kein deterministisches Verwerfen
 * verspäteter/doppelter Events, Locks nur in einer lokalen Map ohne
 * Serialisierung. Dieses Modul ist der **autoritative Kern** dafür – bewusst
 * rein und ohne Socket/Redis/Timer, damit jede Regel ohne Netz testbar ist:
 *
 *   * **Revision**: steigt bei JEDER akzeptierten Mutation (monoton).
 *   * **Sequenz je Sender**: ein Event mit `sequence <= letzter Sequenz` des
 *     Senders ist verspätet → wird verworfen (`stale-sequence`).
 *   * **Event-IDs**: bereits gesehene IDs werden verworfen (`duplicate`).
 *   * **Basisrevision**: ein Event mit gesetzter `baseRevision`, die vom
 *     aktuellen Stand abweicht, wird verworfen (`stale-base-revision`) — der
 *     Absender baut auf einem veralteten Stand auf und bekommt die kanonische
 *     Revision zurueck (Resync), statt einen fremden Stand still zu
 *     ueberschreiben. Fehlt `baseRevision`, wird nicht geprueft.
 *   * **Locks**: atomar (synchrone, nicht unterbrechbare Prüf+Setz-Operation),
 *     lease-basiert über den vorhandenen `LockManager` (Heartbeat, TTL,
 *     Auto-Release). Fremde aktive Locks blockieren `plugin-state`.
 *   * **Snapshot**: `snapshot()` liefert den vollständigen Zustand für
 *     Join/Reconnect; `serialize()`/`restore()` für Redis-Backup.
 *
 * `now` wird überall als Parameter übergeben → deterministisch und testbar.
 */
import { isTrackAnalysisKey, TRACK_ANALYSIS_MAX_CHARS, validateTrackAnalysisEntry } from '../../../shared/trackAnalysis';
import { LockManager, type LeaseLock } from './locking';

/** Server-seitige Mode-State-Machine (L-4): erzwingt gültige Übergänge OFF→ON→AI→OFF. */
export type PluginModuleState = 'OFF' | 'AUTO_AI' | 'PRO';

export interface ModeTransitionResult {
  ok: boolean;
  reason?: 'invalid-transition' | 'ai-not-available' | 'not-lock-holder' | 'mixer-cannot-close';
  currentState?: PluginModuleState;
  targetState?: PluginModuleState;
}

/** Prüft, ob ein Modul AI-Modus unterstuetzt. */
export function hasAiModeForPlugin(pluginId: string): boolean {
  // Nur bestimmte Plugins koennen AI-Modus (AUTO_AI)
  const AI_CAPABLE_PLUGINS: ReadonlySet<string> = new Set([
    'eq', 'dsp', 'effect', 'spatial', 'compressor', 'saturator', 'filter', 'delay', 'reverb',
    // Test-Plugins
    'plug0', 'plug1', 'plug2', 'plug3',
  ]);
  return AI_CAPABLE_PLUGINS.has(pluginId);
}

/** Validiert einen Modus-Uebergang laut State-Machine. */
export function validateModeTransition(
  pluginId: string,
  currentState: PluginModuleState | undefined,
  targetState: PluginModuleState,
  isLockHolder: boolean,
  isDelegated: boolean = false
): ModeTransitionResult {
  const current = currentState ?? 'OFF';
  
  // mixerMONK kann nicht geschlossen werden
  if (pluginId === 'mixer' && targetState === 'OFF') {
    return { ok: false, reason: 'mixer-cannot-close', currentState: current, targetState };
  }
  
  // Nur Lock-Halter (oder dessen valide Delegation) darf State aendern
  if (!isLockHolder && !isDelegated) {
    return { ok: false, reason: 'not-lock-holder', currentState: current, targetState };
  }
  
  // Transition-Validierung
  const validTransitions: Record<PluginModuleState, PluginModuleState[]> = {
    'OFF': ['PRO', 'AUTO_AI'],
    'PRO': ['OFF', 'AUTO_AI'],
    'AUTO_AI': ['OFF', 'PRO'],
  };
  
  // Idempotente Uebergabe (gleicher State) ist erlaubt
  if (current === targetState) {
    return { ok: true, currentState: current, targetState };
  }
  
  if (!validTransitions[current]?.includes(targetState)) {
    return { ok: false, reason: 'invalid-transition', currentState: current, targetState };
  }
  
  // AUTO_AI nur wenn Plugin AI-faehig ist
  if (targetState === 'AUTO_AI' && !hasAiModeForPlugin(pluginId)) {
    return { ok: false, reason: 'ai-not-available', currentState: current, targetState };
  }
  
  return { ok: true, currentState: current, targetState };
}

export interface SessionEventInput {
  /** Eindeutige, client-generierte Event-ID (Pflicht für Dedupe). */
  id: string;
  /** z. B. `plugin-state`. */
  type: string;
  senderUserId: string;
  /** Monotone Sequenz je Sender (optional; fehlt sie, wird nicht dedupliziert). */
  sequence?: number;
  pluginId?: string;
  /** Modul-State (bei `plugin-state`). */
  state?: string;
  timestamp?: number;
  /**
   * COLLAB-P0-001 (Nachtrag): letzte vom Absender gesehene Server-Revision.
   * Fehlt das Feld, wird nicht geprueft (Altverhalten). Ist es gesetzt und
   * weicht vom aktuellen Stand ab, wurde auf einem veralteten Stand
   * aufgebaut -> Ablehnung `stale-base-revision`, keine Mutation.
   */
  baseRevision?: number;
}

type SessionRejectReason = 
  | 'invalid' 
  | 'duplicate' 
  | 'stale-sequence' 
  | 'stale-base-revision' 
  | 'locked-by-other'
  | 'invalid-transition'
  | 'ai-not-available'
  | 'not-lock-holder'
  | 'mixer-cannot-close';

export interface SessionEventResult {
  accepted: boolean;
  reason?: SessionRejectReason;
  /** Revision NACH dem Event (bei Ablehnung: unverändert). */
  revision: number;
  /** Bei `locked-by-other`: aktueller Halter. */
  lockedBy?: string;
  /** Bei `invalid-transition`/`ai-not-available`: aktueller State. */
  currentState?: PluginModuleState;
  /** Bei `invalid-transition`/`ai-not-available`: gewuenschter State. */
  targetState?: PluginModuleState;
}

export interface SessionModuleState {
  state: string;
  /** Revision, bei der der State zuletzt gesetzt wurde. */
  revision: number;
  /** Zuletzt bestätigender User. */
  updatedBy: string;
}

/**
 * Plugin-Einstellungen (Betreiber 2026-10-06): Plugins sind beständig. Der
 * letzte Stand eines Plugins liegt in der Session; wer es als Nächstes holt,
 * startet genau damit. Schreiben darf nur der aktuelle Halter.
 */
export interface PluginSettingsEntry {
  settings: Record<string, unknown>;
  /** Session-Revision beim Speichern (monoton). */
  revision: number;
  updatedBy: string;
  updatedAt: number;
}

/** Obergrenze je Plugin (JSON-Zeichen) – Einstellungen, keine Audiodaten. */
export const MAX_PLUGIN_SETTINGS_CHARS = 64 * 1024;

export type PluginSettingsResult =
  | { ok: true; entry: PluginSettingsEntry }
  | { ok: false; reason: 'invalid' | 'not-owner' | 'too-large' | 'stale' };

/**
 * SP-P2-03: Konfliktregel für Plugin-Stände. `baseRevision` ist die letzte
 * Server-Revision, auf der der Client seinen Stand aufgebaut hat; `actor`
 * identifiziert den Schreiber (Nutzer + ggf. Delegationsgeneration bzw. Undo).
 * Ein Stand, dessen Basis älter ist als der aktuelle Serverstand UND seit dem
 * ein anderer Akteur geschrieben hat, wird als `stale` abgewiesen (der Client
 * holt sich per Resync den Serverstand). Aufeinanderfolgende Sendungen
 * desselben Akteurs bleiben linear (Socket-Reihenfolge) und werden angenommen.
 * Ohne `baseRevision` bleibt das bisherige Verhalten (Altclients).
 */
export interface PluginSettingsWrite {
  baseRevision?: number;
  actor?: string;
}

/**
 * Studio-Speicher (Betreiber 2026-10-06: „Nichts wird auf den Geräten der
 * Nutzer gespeichert"). Alles, was früher im Browser lag (Presets, Favoriten,
 * Autoload, Mappings …), liegt hier – in der Session auf dem Server.
 */
export interface StudioStoreEntry {
  /** JSON-Text des Werts. */
  value: string;
  updatedBy: string;
  updatedAt: number;
}
const MAX_STORE_KEY_CHARS = 128;
const MAX_STORED_ANALYSES = 80;
const MAX_STORE_VALUE_CHARS = 512 * 1024;
const MAX_STORE_TOTAL_CHARS = 16 * 1024 * 1024;
export type StudioStoreResult = { ok: true } | { ok: false; reason: 'invalid' | 'too-large' | 'full' };

export interface AuthoritativeSessionSnapshot {
  revision: number;
  serverTime: number;
  locks: LeaseLock[];
  modules: Record<string, SessionModuleState>;
  sequences: Record<string, number>;
  recentEventCount: number;
  pluginSettings: Record<string, PluginSettingsEntry>;
}

/** JSON-Reviver: Schlüssel, die beim späteren Zusammenführen den Prototyp treffen könnten, gehören in keinen Plugin-Stand. */
function dropPrototypeKeys(key: string, value: unknown): unknown {
  return key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value;
}

export interface SerializedAuthoritativeSession {
  version: 1;
  revision: number;
  locks: LeaseLock[];
  modules: Array<[string, SessionModuleState]>;
  sequences: Array<[string, number]>;
  recentEventIds: string[];
  /** Ab 2026-10-06; ältere Sicherungen haben das Feld nicht. */
  pluginSettings?: Array<[string, PluginSettingsEntry]>;
  /** Ab 2026-10-06 (Studio-Speicher statt Browser-Speicher). */
  studioStore?: Array<[string, StudioStoreEntry]>;
  /** Undo/Redo-Verlauf je Plugin; schreibt und liest die Session-Laufzeit (`server/pluginUndoHistory.ts`). */
  pluginUndo?: unknown;
}

export interface AuthoritativeSessionOptions {
  lockTtlMs?: number;
  /** Ringpuffergröße der gehaltenen Event-IDs (Duplikaterkennung). */
  maxRecentEvents?: number;
  lockManager?: LockManager;
}

const DEFAULT_LOCK_TTL_MS = 60_000;
const DEFAULT_MAX_RECENT_EVENTS = 512;

export class AuthoritativeSession {
  readonly lockTtlMs: number;
  private readonly maxRecentEvents: number;
  private readonly locks: LockManager;
  private revisionCounter = 0;
  private readonly modules = new Map<string, SessionModuleState>();
  private readonly sequences = new Map<string, number>();
  private readonly pluginSettings = new Map<string, PluginSettingsEntry>();
  /** SP-P2-03: letzter Schreiber je Plugin (flüchtig; fehlt er, gilt `updatedBy|`). */
  private readonly pluginSettingsActor = new Map<string, string>();
  private readonly studioStore = new Map<string, StudioStoreEntry>();
  private readonly recentEventIds: string[] = [];
  private readonly recentEventSet = new Set<string>();
  /**
   * Synchronous notification for authority-relevant changes (lock owner, module
   * mode). Consumers (backend-Main authorization cache) invalidate on it; it never
   * decides anything itself and must not throw.
   */
  onAuthorityChange: ((reason: string, pluginId?: string) => void) | null = null;
  /** Eine Plugin-Einstellung wurde angenommen (nur Meldung). */
  onSettingsChange: (() => void) | null = null;
  private authorityChanged(reason: string, pluginId?: string): void {
    try { this.onAuthorityChange?.(reason, pluginId); } catch { /* notification only */ }
  }

  constructor(options: AuthoritativeSessionOptions = {}) {
    this.lockTtlMs = Number.isFinite(options.lockTtlMs) && (options.lockTtlMs as number) > 0
      ? (options.lockTtlMs as number)
      : DEFAULT_LOCK_TTL_MS;
    this.maxRecentEvents = Number.isFinite(options.maxRecentEvents) && (options.maxRecentEvents as number) > 0
      ? Math.floor(options.maxRecentEvents as number)
      : DEFAULT_MAX_RECENT_EVENTS;
    this.locks = options.lockManager ?? new LockManager();
  }

  get revision(): number {
    return this.revisionCounter;
  }

  /**
   * Basisrevision fuer die Konfliktpruefung eines Events (optimistische
   * Nebenlaeufigkeit).
   *
   * Mit `pluginId`: die Revision, bei der DIESES Plugin zuletzt geschrieben
   * wurde (0, solange es nie geschrieben wurde). Ohne `pluginId`: der globale
   * Zaehler — andere Event-Typen haben keinen eigenen Stand.
   *
   * Derselbe Wert geht als kanonische Revision in die Ablehnung zurueck, damit
   * der Absender genau die Zahl nachzieht, gegen die er verglichen wird.
   */
  private baseRevisionFor(pluginId?: string): number {
    const id = typeof pluginId === 'string' ? pluginId.trim() : '';
    if (!id) return this.revisionCounter;
    return this.modules.get(id)?.revision ?? 0;
  }

  private rememberEvent(id: string): void {
    this.recentEventIds.push(id);
    this.recentEventSet.add(id);
    while (this.recentEventIds.length > this.maxRecentEvents) {
      const oldest = this.recentEventIds.shift();
      if (oldest !== undefined) this.recentEventSet.delete(oldest);
    }
  }

  /**
   * Wendet ein Event an. Synchron und ohne I/O → die Prüf-und-Setz-Folge ist
   * in Node atomar (ein Event wird nie teilweise angewendet).
   */
  applyEvent(event: SessionEventInput, now = Date.now()): SessionEventResult {
    const id = typeof event?.id === 'string' ? event.id.trim() : '';
    const sender = typeof event?.senderUserId === 'string' ? event.senderUserId.trim() : '';
    const type = typeof event?.type === 'string' ? event.type.trim() : '';
    if (!id || !sender || !type) return { accepted: false, reason: 'invalid', revision: this.revisionCounter };

    if (this.recentEventSet.has(id)) return { accepted: false, reason: 'duplicate', revision: this.revisionCounter };

    // Optimistische Nebenlaeufigkeit: Der Absender hat den Stand gesehen, auf dem
    // er aufbaut. Weicht seine Basis vom aktuellen Stand ab, hat ein ANDERER
    // Client zwischenzeitlich geschrieben - wir lehnen ab (keine Mutation) und
    // geben die kanonische Revision zurueck, damit der Absender neu aufsetzen
    // kann. Genau dieser Vergleich fehlte; zwei Absender auf derselben Basis
    // konnten sich sonst gegenseitig still ueberschreiben.
    //
    // Vergleichsbasis ist die Revision DIESES PLUGINS, nicht der globale Zaehler:
    // der globale steigt auch, wenn ein anderer Nutzer ein ANDERES Plugin
    // aendert. Mit vier Nutzern waere das der Normalfall (A aendert X, B aendert
    // Y) - kein Konflikt, aber der globale Vergleich wuerde Bs Send ablehnen und
    // Resync-Rauschen erzeugen. Die Modul-Revision ist genau der Stand des
    // Globalzaehlers, bei dem dieses Plugin zuletzt geschrieben wurde; der Client
    // lernt denselben Wert aus `session-state`, dem Broadcast, dem Ack und dem
    // Rejected-Payload. Ein Plugin ohne Schreibvorgang hat die Basis 0.
    // Nur fuer Events OHNE pluginId (andere Event-Typen) bleibt der globale
    // Zaehler die Basis.
    if (typeof event.baseRevision === 'number' && Number.isFinite(event.baseRevision)) {
      const basis = this.baseRevisionFor(event.pluginId);
      if (event.baseRevision !== basis) {
        return { accepted: false, reason: 'stale-base-revision', revision: basis };
      }
    }

    if (typeof event.sequence === 'number' && Number.isFinite(event.sequence)) {
      const last = this.sequences.get(sender);
      // Gleiche Sequenz erneut oder kleinere Zahl = verspätet/veraltet.
      if (last !== undefined && event.sequence <= last) {
        return { accepted: false, reason: 'stale-sequence', revision: this.revisionCounter };
      }
    }

    // Lock-Durchsetzung: nur der aktive Halter darf `plugin-state` schreiben.
    if (type === 'plugin-state' && event.pluginId) {
      const owner = this.locks.ownerOf(event.pluginId, now);
      if (owner && owner !== sender) {
        return { accepted: false, reason: 'locked-by-other', revision: this.revisionCounter, lockedBy: owner };
      }
    }

    // L-4: Server-seitige Mode-State-Machine (OFF→ON→AI→OFF) erzwingen
    if (type === 'plugin-state' && event.pluginId && typeof event.state === 'string') {
      const pluginId = event.pluginId;
      const targetState = event.state as PluginModuleState;
      const currentModule = this.modules.get(pluginId);
      const currentState = currentModule?.state as PluginModuleState | undefined;
      const isLockHolder = this.locks.ownerOf(pluginId, now) === sender;
      const isDelegated = false; // Delegation-Check passiert im Socket-Handler (realtime.ts)
      
      const transitionResult = validateModeTransition(pluginId, currentState, targetState, isLockHolder, isDelegated);
      if (!transitionResult.ok) {
        return { 
          accepted: false, 
          reason: transitionResult.reason ?? 'invalid-transition', 
          revision: this.revisionCounter,
          currentState: transitionResult.currentState,
          targetState: transitionResult.targetState,
        };
      }
    }

    this.revisionCounter += 1;
    if (typeof event.sequence === 'number' && Number.isFinite(event.sequence)) {
      this.sequences.set(sender, event.sequence);
    }
    this.rememberEvent(id);
    if (type === 'plugin-state' && event.pluginId && typeof event.state === 'string') {
      this.modules.set(event.pluginId, { state: event.state, revision: this.revisionCounter, updatedBy: sender });
      this.authorityChanged('mode', event.pluginId);
    }
    return { accepted: true, revision: this.revisionCounter };
  }

  // -------------------------------------------------------------------------
  // Locks (atomar, lease-basiert)
  // -------------------------------------------------------------------------

  /** Sperrt ein Plugin. Gleicher Halter = Heartbeat (Lease verlängert). */
  acquireLock(pluginId: string, userId: string, now = Date.now(), ttlMs = this.lockTtlMs): { ok: boolean; lockedBy?: string } {
    if (!pluginId || !userId) return { ok: false, lockedBy: this.locks.ownerOf(pluginId, now) ?? undefined };
    const previous = this.locks.ownerOf(pluginId, now);
    const acquireResult = this.locks.acquire(pluginId, userId, ttlMs, now);
    if (acquireResult.ok && previous !== userId) this.authorityChanged('lock-acquire', pluginId);
    return acquireResult.ok ? { ok: true } : { ok: false, lockedBy: this.locks.ownerOf(pluginId, now) ?? undefined };
  }

  renewLock(pluginId: string, userId: string, now = Date.now(), ttlMs = this.lockTtlMs): boolean {
    return this.locks.renew(pluginId, userId, ttlMs, now).ok;
  }

  releaseLock(pluginId: string, userId: string, now = Date.now()): boolean {
    const result = this.locks.release(pluginId, userId, now);
    if (result.ok) this.authorityChanged('lock-release', pluginId);
    return result.ok;
  }

  /**
   * Uebertraegt einen Lock gezielt vom aktuellen Halter auf einen anderen Nutzer
   * (Betreiberentscheidung 2026-09-17, COLLAB-P0-004 Teil 2: „der Halter kann
   * mixerMONK weitergeben, dann ist der neue Halter der Einzige, der den Mainsound
   * beeinflusst").
   *
   * Atomar in einem Schritt: nur der AKTUELLE Halter darf uebertragen (kein
   * Admin-/Rollen-Fallback), und der neue Halter muss eine echte Identitaet sein.
   * Die Mitgliedschaft im Raum prueft der Server (Socket-Pfad), weil die Session
   * selbst keine Raum-Mitgliederliste kennt.
   */
  transferLock(
    pluginId: string,
    fromUserId: string,
    toUserId: string,
    now = Date.now(),
    ttlMs = this.lockTtlMs,
  ): { ok: boolean; reason?: 'invalid' | 'not-owner' | 'same-owner'; lockedBy?: string } {
    // IDs defensiv normalisieren: Leerzeichen duerfen keinen "Geister-Halter" erzeugen
    // (der Test dazu hat genau das aufgedeckt - '   ' ging vorher als Nutzer durch).
    const from = typeof fromUserId === 'string' ? fromUserId.trim() : '';
    const to = typeof toUserId === 'string' ? toUserId.trim() : '';
    if (!pluginId || !from || !to) {
      return { ok: false, reason: 'invalid', lockedBy: this.locks.ownerOf(pluginId, now) ?? undefined };
    }
    if (from === to) {
      return { ok: false, reason: 'same-owner', lockedBy: from };
    }
    const owner = this.locks.ownerOf(pluginId, now);
    if (owner !== from) {
      return { ok: false, reason: 'not-owner', lockedBy: owner ?? undefined };
    }
    // Lease sauber umschreiben: erst freigeben, dann fuer den neuen Halter setzen.
    const releaseResult = this.locks.release(pluginId, from, now);
    if (!releaseResult.ok) {
      return { ok: false, reason: 'invalid', lockedBy: this.locks.ownerOf(pluginId, now) ?? undefined };
    }
    const acquireResult = this.locks.acquire(pluginId, to, ttlMs, now);
    this.authorityChanged('lock-transfer', pluginId);
    if (!acquireResult.ok) {
      return { ok: false, reason: 'invalid', lockedBy: acquireResult.lockedBy ?? this.locks.ownerOf(pluginId, now) ?? undefined };
    }
    return { ok: true, lockedBy: toUserId };
  }


  /**
   * UI2-P0-001: Sorgt dafuer, dass `pluginId` (mixerMONK) immer genau einen Halter
   * hat. `memberIdsInJoinOrder` ist die Mitgliederliste in Beitrittsreihenfolge
   * (aeltester zuerst). Hat das Plugin keinen Halter oder ist der Halter nicht
   * mehr im Raum, bekommt es das am laengsten anwesende Mitglied.
   * Liefert den neuen Halter oder `null`, wenn sich nichts geaendert hat.
   */
  ensureHolder(
    pluginId: string,
    memberIdsInJoinOrder: readonly string[],
    now = Date.now(),
    ttlMs = this.lockTtlMs,
  ): string | null {
    const members = memberIdsInJoinOrder.map((m) => (typeof m === 'string' ? m.trim() : '')).filter(Boolean);
    const owner = this.locks.ownerOf(pluginId, now);
    if (owner && members.includes(owner)) return null;
    if (owner) { this.locks.release(pluginId, owner, now); this.authorityChanged('lock-release', pluginId); }
    const next = members[0];
    if (!next) return null;
    const acquireResult = this.locks.acquire(pluginId, next, ttlMs, now);
    if (acquireResult.ok) this.authorityChanged('lock-acquire', pluginId);
    return acquireResult.ok ? next : null;
  }

  lockOwner(pluginId: string, now = Date.now()): string | null {
    return this.locks.ownerOf(pluginId, now);
  }

  /** IDEA-2026-10-07-A-F1: Hält der User mindestens einen gültigen Lock? */
  userHoldsAnyLock(userId: string, now = Date.now()): boolean {
    if (!userId) return false;
    return this.locks.snapshot(now).some((lock) => lock.ownerId === userId);
  }

  /** Gibt alle Locks eines Users frei (Disconnect/Leave). Liefert die Plugin-IDs. */
  releaseUserLocks(userId: string, now = Date.now()): string[] {
    const released: string[] = [];
    if (!userId) return released;
    // Auch bereits abgelaufene Locks melden (der Server broadcastet dann
    // `plugin-unlock` mit Grund – kein clientseitig hängender Lock).
    for (const lock of this.locks.all()) {
      if (lock.ownerId === userId) {
        this.locks.release(lock.objectId, userId, now);
        released.push(lock.objectId);
      }
    }
    if (released.length) this.authorityChanged('lock-release');
    return released;
  }

  /** Räumt abgelaufene Locks ab und liefert deren Plugin-IDs (für Broadcast). */
  sweepExpiredLocks(now = Date.now()): string[] {
    // `all()` liefert die Rohliste ohne Ablauf-Filter – nicht `snapshot(now)`,
    // das die abgelaufenen Locks schon vorher entfernen würde.
    const expired = this.locks.all().filter((l) => l.leaseUntil <= now).map((l) => l.objectId);
    this.locks.expireAll(now);
    if (expired.length) this.authorityChanged('lock-expiry');
    return expired;
  }

  // -------------------------------------------------------------------------
  // Plugin-Einstellungen (beständige Plugins)
  // -------------------------------------------------------------------------

  /** Speichert den Stand eines Plugins – nur vom aktuellen Halter. */
  setPluginSettings(pluginId: string, userId: string, settings: unknown, now = Date.now(), authorizeDelegation?: () => boolean,
    write: PluginSettingsWrite = {}): PluginSettingsResult {
    if (!pluginId || !userId || !settings || typeof settings !== 'object' || Array.isArray(settings)) {
      return { ok: false, reason: 'invalid' };
    }
    // The server supplies this synchronous validator only for an attested generation.
    if (this.locks.ownerOf(pluginId, now) !== userId && !authorizeDelegation?.()) return { ok: false, reason: 'not-owner' };
    let json: string;
    try {
      // NaN/Infinity würden als `null` gespeichert: ablehnen statt still verfälschen.
      json = JSON.stringify(settings, (_key, value: unknown) => {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('non-finite number');
        return value;
      });
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    if (json.length > MAX_PLUGIN_SETTINGS_CHARS) return { ok: false, reason: 'too-large' };
    const actor = write.actor ?? userId;
    const current = this.pluginSettings.get(pluginId);
    if (current && typeof write.baseRevision === 'number' && Number.isSafeInteger(write.baseRevision)
      && write.baseRevision < current.revision
      && (this.pluginSettingsActor.get(pluginId) ?? `${current.updatedBy}|`) !== actor) {
      return { ok: false, reason: 'stale' };
    }
    this.revisionCounter += 1;
    const parsed = JSON.parse(json, dropPrototypeKeys) as Record<string, unknown>;
    // SP-P2-03: spatialMONK-Raumrevision vergibt der Server (monoton, = Session-Revision).
    if (pluginId === 'spatial' && parsed.room && typeof parsed.room === 'object' && !Array.isArray(parsed.room)) {
      (parsed.room as Record<string, unknown>).revision = this.revisionCounter;
    }
    this.pluginSettingsActor.set(pluginId, actor);
    const entry: PluginSettingsEntry = {
      settings: parsed,
      revision: this.revisionCounter,
      updatedBy: userId,
      updatedAt: now,
    };
    this.pluginSettings.set(pluginId, entry);
    try { this.onSettingsChange?.(); } catch { /* notification only */ }
    return { ok: true, entry };
  }

  getPluginSettings(pluginId: string): PluginSettingsEntry | null {
    return this.pluginSettings.get(pluginId) ?? null;
  }

  // -------------------------------------------------------------------------
  // Studio-Speicher (statt Browser-Speicher)
  // -------------------------------------------------------------------------

  /** Setzt einen Eintrag; `value` ist JSON-Text. Jeder Session-Nutzer darf schreiben. */
  storeSet(key: string, value: string, userId: string, now = Date.now()): StudioStoreResult {
    if (typeof key !== 'string' || !key || key.length > MAX_STORE_KEY_CHARS || typeof value !== 'string') {
      return { ok: false, reason: 'invalid' };
    }
    try {
      JSON.parse(value);
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    if (value.length > MAX_STORE_VALUE_CHARS) return { ok: false, reason: 'too-large' };
    // G5: gespeicherte Musikanalyse – Form, Wertebereiche und Größe prüfen.
    if (isTrackAnalysisKey(key)) {
      if (value.length > TRACK_ANALYSIS_MAX_CHARS) return { ok: false, reason: 'too-large' };
      if (!validateTrackAnalysisEntry(key, value)) return { ok: false, reason: 'invalid' };
      // Nur die zuletzt gespielten Titel: der ganze Speicher wird bei jeder Änderung gesichert.
      const known = [...this.studioStore].filter(([k]) => k !== key && isTrackAnalysisKey(k)).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
      for (const [k] of known.slice(0, Math.max(0, known.length - MAX_STORED_ANALYSES + 1))) this.studioStore.delete(k);
    }
    let total = value.length;
    for (const [k, e] of this.studioStore) if (k !== key) total += e.value.length;
    if (total > MAX_STORE_TOTAL_CHARS) return { ok: false, reason: 'full' };
    this.studioStore.set(key, { value, updatedBy: userId, updatedAt: now });
    return { ok: true };
  }

  storeRemove(key: string): boolean {
    return this.studioStore.delete(key);
  }

  storeGet(key: string): string | null {
    return this.studioStore.get(key)?.value ?? null;
  }

  /** Alle Einträge (für das Vorladen beim Start). */
  storeAll(): Record<string, string> {
    return Object.fromEntries([...this.studioStore.entries()].map(([k, e]) => [k, e.value]));
  }

  // -------------------------------------------------------------------------
  // Snapshot / Persistenz
  // -------------------------------------------------------------------------

  /** Vollständiger Zustand für Join/Reconnect. */
  snapshot(now = Date.now()): AuthoritativeSessionSnapshot {
    return {
      revision: this.revisionCounter,
      serverTime: now,
      locks: this.locks.snapshot(now),
      modules: Object.fromEntries(this.modules),
      sequences: Object.fromEntries(this.sequences),
      recentEventCount: this.recentEventIds.length,
      pluginSettings: Object.fromEntries(this.pluginSettings),
    };
  }

  /** JSON-sicherer Zustand für Redis/Backup. */
  serialize(now = Date.now()): SerializedAuthoritativeSession {
    return {
      version: 1,
      revision: this.revisionCounter,
      locks: this.locks.snapshot(now),
      modules: [...this.modules.entries()],
      sequences: [...this.sequences.entries()],
      recentEventIds: [...this.recentEventIds],
      pluginSettings: [...this.pluginSettings.entries()],
      studioStore: [...this.studioStore.entries()],
    };
  }

  /** Stellt einen serialisierten Zustand wieder her (Redis-Recovery). */
  static restore(data: SerializedAuthoritativeSession, options: AuthoritativeSessionOptions = {}): AuthoritativeSession {
    const session = new AuthoritativeSession({ ...options, lockManager: new LockManager() });
    if (!data || data.version !== 1) return session;
    session.revisionCounter = Number.isFinite(data.revision) && data.revision > 0 ? Math.floor(data.revision) : 0;
    session.locks.restore(Array.isArray(data.locks) ? data.locks : []);
    for (const [pluginId, moduleState] of Array.isArray(data.modules) ? data.modules : []) {
      if (typeof pluginId === 'string' && moduleState && typeof moduleState.state === 'string') {
        session.modules.set(pluginId, {
          // KI-Delegationen überleben keinen Neustart (AGENTS.md, Runde 5): ohne gültige Generation
          // darf kein Plugin weiter als KI-gesteuert gelten – wie beim Widerruf wird es ausgeschaltet.
          state: moduleState.state === 'AUTO_AI' ? 'OFF' : moduleState.state,
          revision: Number.isFinite(moduleState.revision) ? moduleState.revision : 0,
          updatedBy: typeof moduleState.updatedBy === 'string' ? moduleState.updatedBy : '',
        });
      }
    }
    for (const [userId, sequence] of Array.isArray(data.sequences) ? data.sequences : []) {
      if (typeof userId === 'string' && Number.isFinite(sequence)) session.sequences.set(userId, sequence);
    }
    for (const id of Array.isArray(data.recentEventIds) ? data.recentEventIds : []) {
      if (typeof id === 'string' && id && !session.recentEventSet.has(id)) session.rememberEvent(id);
    }
    for (const [pluginId, entry] of Array.isArray(data.pluginSettings) ? data.pluginSettings : []) {
      if (typeof pluginId === 'string' && entry && entry.settings && typeof entry.settings === 'object' && !Array.isArray(entry.settings)) {
        session.pluginSettings.set(pluginId, {
          settings: entry.settings,
          revision: Number.isFinite(entry.revision) ? entry.revision : 0,
          updatedBy: typeof entry.updatedBy === 'string' ? entry.updatedBy : '',
          updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        });
      }
    }
    for (const [key, entry] of Array.isArray(data.studioStore) ? data.studioStore : []) {
      if (typeof key === 'string' && entry && typeof entry.value === 'string') {
        session.studioStore.set(key, {
          value: entry.value,
          updatedBy: typeof entry.updatedBy === 'string' ? entry.updatedBy : '',
          updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        });
      }
    }
    return session;
  }
}

/** Persistenz-Schnittstelle (Redis im Betrieb, In-Memory in Tests). */
export interface AuthoritativeSessionPersistence {
  load(): Promise<SerializedAuthoritativeSession | null>;
  save(state: SerializedAuthoritativeSession): Promise<void>;
}

export class MemorySessionPersistence implements AuthoritativeSessionPersistence {
  private state: SerializedAuthoritativeSession | null = null;
  async load(): Promise<SerializedAuthoritativeSession | null> {
    return this.state ? JSON.parse(JSON.stringify(this.state)) as SerializedAuthoritativeSession : null;
  }
  async save(state: SerializedAuthoritativeSession): Promise<void> {
    this.state = JSON.parse(JSON.stringify(state)) as SerializedAuthoritativeSession;
  }
}
