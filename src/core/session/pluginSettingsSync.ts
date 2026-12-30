/**
 * Beständige Plugins (Betreiber 2026-10-06)
 * =========================================
 * „Wenn User 3 aus dem EQ rausgeht und User 4 rein, muss die Einstellung
 * bleiben – für alle Plugins. So kann man switchen oder jemand anders kurz
 * übernehmen lassen."
 *
 * Der Stand eines Plugins liegt in der Session auf dem Server
 * (AuthoritativeSession.setPluginSettings, mit der Session gesichert):
 *
 *   - Öffnen (Halter, ON): das Terminal liest den letzten Stand → Einstiegsstand.
 *   - Ändern: kurz entprellt an den Server (nur der Halter darf schreiben).
 *   - Verlassen (ON → OFF, Mixer übergeben, Seite schließen): sofort senden.
 *   - Der Server verteilt jeden Stand, damit der nächste Halter ihn schon hat.
 *
 * Diese Datei ist der reine Speicher (ohne Socket/Browser), damit er testbar
 * ist. Die Anbindung macht `src/hooks/usePluginSettings.ts`.
 */

export type PluginSettings = Record<string, unknown>;

export interface PluginSettingsRecord {
  settings: PluginSettings;
  /** Session-Revision; ältere Stände überschreiben nie neuere. */
  revision: number;
  updatedBy: string;
}

export interface PluginSettingsTransport {
  /**
   * `automated`: von der Automations-Wiedergabe gesetzte Werte (Pfad → Wert);
   * nur vorhanden, wenn der ausstehende Stand Wiedergabe-Werte enthält.
   */
  send(pluginId: string, settings: PluginSettings, generation?: string | null, automated?: Record<string, number>, baseRevision?: number): void;
  /** Capture at write time: a delayed flush must retain a revoked generation. */
  getGeneration?(pluginId: string): string | null;
  /** Hält dieser Nutzer das Plugin gerade? Nur dann wird gesendet. */
  isHolder(pluginId: string): boolean;
  setTimer(fn: () => void, ms: number): unknown;
  /** Uhr in ms (Tests); Standard `performance.now`. */
  now?(): number;
  clearTimer(handle: unknown): void;
}

const PLUGIN_SETTINGS_DEBOUNCE_MS = 250;
/**
 * Regler, die den Main formen: die erste Änderung geht sofort raus, beim Ziehen folgt alle 100 ms
 * ein Zwischenstand. Reines Entprellen ließ Main eine ganze Fahrt als einen Sprung am Ende hören.
 */
const LIVE_PLUGINS: ReadonlySet<string> = new Set(['mixer', 'eq', 'dsp', 'effect', 'spatial', 'master']);
const LIVE_PACE_MS = 100;
/** So lange wartet ein gesendeter Stand auf seine Bestätigung, danach gilt wieder jeder Server-Stand. */
const ACK_WAIT_MS = 5000;

const isPlainObject = (v: unknown): v is PluginSettings => !!v && typeof v === 'object' && !Array.isArray(v);

export class PluginSettingsStore {
  private readonly records = new Map<string, PluginSettingsRecord>();
  private readonly pending = new Map<string, { settings: PluginSettings; timer: unknown; generation?: string | null; automated?: Record<string, number> }>();

  private readonly sentAt = new Map<string, number>();
  /** Gesendete, noch nicht bestätigte Stände je Plugin. */
  private readonly unconfirmed = new Map<string, number>();
  private now(): number { return this.transport.now?.() ?? performance.now(); }

  constructor(private readonly transport: PluginSettingsTransport, private readonly debounceMs = PLUGIN_SETTINGS_DEBOUNCE_MS) {}

  /** Stand vom Server übernehmen (Snapshot beim Beitritt oder Meldung eines Halters). */
  accept(pluginId: string, raw: unknown): boolean {
    if (!pluginId || !raw || typeof raw !== 'object') return false;
    const r = raw as Partial<PluginSettingsRecord>;
    if (!isPlainObject(r.settings)) return false;
    const revision = Number.isFinite(r.revision) ? Number(r.revision) : 0;
    const current = this.records.get(pluginId);
    if (current && current.revision > revision) return false;
    // Eigene, noch nicht gesendete Änderungen gewinnen gegen ältere Server-Stände.
    if (this.pending.has(pluginId)) return false;
    this.records.set(pluginId, { settings: r.settings, revision, updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : '' });
    return true;
  }

  /**
   * Antwort auf einen eigenen Stand. Beim Ziehen sind mehrere unterwegs: Solange ein neuerer aussteht,
   * zählt von der Bestätigung nur die Revision – sonst spränge der Regler auf eine ältere Stelle zurück.
   */
  acknowledge(pluginId: string, raw: unknown): boolean {
    const open = (this.unconfirmed.get(pluginId) ?? 0) - 1;
    if (open > 0) this.unconfirmed.set(pluginId, open); else this.unconfirmed.delete(pluginId);
    if (open <= 0 && !this.pending.has(pluginId)) return this.accept(pluginId, raw);
    const current = this.records.get(pluginId), revision = Number((raw as { revision?: unknown } | null)?.revision);
    if (current && revision > current.revision) this.records.set(pluginId, { ...current, revision });
    return false;
  }
  /** Der Server hat einen eigenen Stand abgelehnt: ab jetzt gilt wieder seiner. */
  rejected(pluginId: string): void { this.unconfirmed.delete(pluginId); }
  /** Verbindung weg: ausstehende Bestätigungen kommen nicht mehr, nach dem Wiederbeitritt gilt der Server-Stand. */
  connectionLost(): void { this.unconfirmed.clear(); }
  private awaitsAck(pluginId: string): boolean {
    return this.unconfirmed.has(pluginId) && this.now() - (this.sentAt.get(pluginId) ?? 0) < ACK_WAIT_MS;
  }

  /** A different session instance starts with a fresh revision sequence. */
  reset(): void {
    for (const entry of this.pending.values()) this.transport.clearTimer(entry.timer);
    this.pending.clear();
    this.unconfirmed.clear();
    this.records.clear();
  }

  /** Alle Stände aus einem Session-Snapshot (`pluginSettings`) übernehmen. */
  acceptSnapshot(snapshot: unknown): void {
    const map = (snapshot as { pluginSettings?: unknown } | null)?.pluginSettings;
    if (!isPlainObject(map)) return;
    // Ein Sammelstand kann vor dem eigenen, noch unbestätigten Stand entstanden sein.
    for (const [pluginId, entry] of Object.entries(map)) if (!this.awaitsAck(pluginId)) this.accept(pluginId, entry);
  }

  /**
   * Letzter bekannter Stand eines Plugins (Einstiegsstand beim Öffnen). Mit
   * `section` der Teil eines Plugins mit mehreren Bereichen (z. B. syntisampler:
   * Sampler, MPC, Synth) – jeder Bereich speichert unabhängig.
   */
  read<T = PluginSettings>(pluginId: string, section?: string): T | null {
    const settings = this.records.get(pluginId)?.settings;
    if (!settings) return null;
    if (!section) return settings as T;
    const part = settings[section];
    return isPlainObject(part) ? (part as T) : null;
  }

  /**
   * Neuer Stand vom Terminal. Gleiche Werte werden ignoriert (das Terminal
   * meldet beim Öffnen oft den geladenen Stand zurück). Gesendet wird nur, wenn
   * dieser Nutzer das Plugin hält – eine versteckte Kopie schreibt nie.
   */
  write(pluginId: string, settings: PluginSettings, section?: string, meta?: { automated?: Record<string, number> }): void {
    if (!pluginId || !isPlainObject(settings)) return;
    if (!this.transport.isHolder(pluginId)) return;
    const current = this.records.get(pluginId);
    let copy: PluginSettings;
    try {
      const part = JSON.parse(JSON.stringify(settings)) as PluginSettings;
      copy = section ? { ...(current?.settings ?? {}), [section]: part } : part;
    } catch {
      return;
    }
    if (current && JSON.stringify(current.settings) === JSON.stringify(copy)) return;
    this.records.set(pluginId, { settings: copy, revision: current?.revision ?? 0, updatedBy: current?.updatedBy ?? '' });
    const prev = this.pending.get(pluginId);
    // Im Live-Tempo läuft die Frist ab dem letzten Senden weiter, sonst beginnt sie mit jeder Änderung neu.
    const live = LIVE_PLUGINS.has(pluginId);
    if (prev && !live) this.transport.clearTimer(prev.timer);
    // Wiedergabe-Werte bis zum Senden sammeln (Capture-Ausschluss am Server).
    const automated = prev?.automated || meta?.automated ? { ...prev?.automated, ...meta?.automated } : undefined;
    const entry = { settings: copy, timer: prev?.timer, generation: this.transport.getGeneration?.(pluginId), ...(automated ? { automated } : {}) };
    this.pending.set(pluginId, entry);
    if (!prev || !live) entry.timer = this.transport.setTimer(() => this.flush(pluginId), live ? Math.max(0, (this.sentAt.get(pluginId) ?? -Infinity) + LIVE_PACE_MS - this.now()) : this.debounceMs);
  }

  /** Ausstehenden Stand sofort senden (Verlassen, Übergabe, Seite schließen). */
  flush(pluginId: string): void {
    const p = this.pending.get(pluginId);
    if (!p) return;
    this.transport.clearTimer(p.timer);
    this.pending.delete(pluginId);
    this.unconfirmed.set(pluginId, (this.awaitsAck(pluginId) ? this.unconfirmed.get(pluginId) ?? 0 : 0) + 1);
    this.sentAt.set(pluginId, this.now());
    // SP-P2-03: Basis = letzte bekannte Serverrevision; ein veralteter Stand eines
    // anderen Akteurs wird vom Server abgewiesen (→ Resync).
    const base = this.records.get(pluginId)?.revision ?? 0;
    this.transport.send(pluginId, p.settings, this.transport.getGeneration ? p.generation : undefined, p.automated, base);
  }

  flushAll(): void {
    for (const id of [...this.pending.keys()]) this.flush(id);
  }

  /** Plugins mit bekanntem Stand. */
  ids(): string[] {
    return [...this.records.keys()];
  }

  hasPending(pluginId: string): boolean {
    return this.pending.has(pluginId);
  }
}

/**
 * Übernimmt aus einem gespeicherten Stand nur Felder, die es in den Standard-
 * werten gibt und die denselben Typ haben (Zahlen endlich). Ein Stand eines
 * anderen Nutzers oder einer älteren Version bricht so nie ein Terminal.
 */
export function mergeKnown<T extends object>(defaults: T, saved: unknown): T {
  const out = { ...defaults } as Record<string, unknown>;
  if (!isPlainObject(saved)) return out as T;
  for (const key of Object.keys(defaults)) {
    const value = saved[key];
    const def = (defaults as Record<string, unknown>)[key];
    if (value === undefined || typeof value !== typeof def) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    if (Array.isArray(def) !== Array.isArray(value)) continue;
    out[key] = value;
  }
  return out as T;
}
