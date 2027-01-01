/**
 * audioMONASTRY · Storage-Adapter (Plattform-Kapsel)
 * ===================================================
 * Betreiber 2026-10-06: „NICHTS wird auf den Geräten der Nutzer gespeichert.
 * Keine Sounds, keine Audio, nichts."
 *
 * Dieser Adapter berührt deshalb KEINEN Browser-Speicher mehr (kein
 * localStorage/sessionStorage) – mit einer Ausnahme, siehe „Persönlich". Die Schnittstelle bleibt gleich und synchron;
 * dahinter liegen zwei Ziele:
 *
 *   Studio-Speicher (Server) – Studio-Daten: Presets, Favoriten, Autoload,
 *     Mappings, Stream-Einstellung … Beim Start vorgeladen (GET /api/store),
 *     Schreiben über den Socket an die Session, Änderungen anderer Geräte
 *     kommen zurück (src/utils/studioStoreSync.ts).
 *   Arbeitsspeicher – Protokolle, Zwischenspeicher, gerätebezogene Dinge
 *     (Audio-Eingang, Name/Farbe, Undo-Punkt). Weg nach dem Neuladen.
 *
 *   Persönlich (Betreiber 2026-12-23) – die Schlüssel in PERSONAL_KEYS liegen je
 *     Anmeldename im Browser und kommen nach dem Neuladen zurück. Nur Bedien-
 *     Vorlieben, nie Audio, Projekte, Presets oder Zugangsdaten.
 *
 * Neue Schlüssel gehen standardmäßig auf den Server; nur die Liste unten
 * bleibt im Arbeitsspeicher.
 */

import { studioNameFromCookies } from '../core/session/studioName';
import { getSessionIdentity } from '../core/session/sessionIdentity';

/** Persönliche Vorlieben: je Anmeldename in diesem Browser, nie in der Session. */
const PERSONAL_KEYS: readonly string[] = [
  'audiomonastry_audio_settings', // Ein-/Ausgabegerät, eigene Abhörlautstärke, MIDI
  'audiomonastry_metronome', // Metronom an/aus + Lautstärke
  'audiomonastry_binaural_volume', // Lautstärke „Kopfhörer 3D“
  'audiomonastry_binaural_room', // Raumanteil „Kopfhörer 3D“
  'audiomonastry_view', // eingeklappte Plugins
  'audiomonastry_spatial_window', // Lage des Fensters „spatialMONK · LIVE“
];
/** Der einzige Eintrag, den die App im Browser anlegt: { v, users: { name: { key: value } } }. */
const PERSONAL_STORE = 'audiomonastry_personal';
const MAX_PERSONAL_VALUE = 20_000;
const MAX_PERSONAL_USERS = 12;

/** Schlüssel (oder Präfixe mit `*`), die nur im Arbeitsspeicher leben. */
const MEMORY_ONLY_KEYS: readonly string[] = [
  'moa-log-*', // Assistenten-Verlauf je Plugin (Anzeige)
  'audiomonastry_audit_log', // lokale Audit-Kopie (der Server auditiert selbst)
  'audiomonastry_error_log', // Fehler-Warteschlange für die Telemetrie
  'audiomonastry_usage', // Nutzungszähler (Telemetrie)
  'am_analysis', // Analyse-Zwischenspeicher
  'audiomonastry_user_*', // Name/Farbe/ID dieses Fensters
  'audiomonastry_module_states', // Modul-Zustände – Wahrheit ist die Session
  // AUDIT-2026-10-30-P0-002: `audiomonastry_local_presets`/`dropmonk_presets`
  // standen hier (DA-2026-09-29-034, Kollisionen im Multi-User-Mirroring).
  // Folge: die Legacy-Migration hat die Schluessel nie uebernommen, aber das
  // Geraete-localStorage sofort geleert -> alle alten Presets waren nach dem
  // ersten Start weg. Datenverlust wiegt schwerer als die Mirroring-Kollision;
  // Presets sind deshalb wieder Studio-Speicher (Server-Wahrheit) und werden
  // migriert. Schreibzugriffe lesen den Serverstand vorher (presetStore.ts),
  // damit parallele Geraete ihre Listen nicht blind ueberschreiben.
];

/** Nie an den Server: Arbeitsspeicher und persönliche Schlüssel. */
export function isMemoryOnlyKey(key: string): boolean {
  return PERSONAL_KEYS.includes(key) || MEMORY_ONLY_KEYS.some((k) => (k.endsWith('*') ? key.startsWith(k.slice(0, -1)) : key === k));
}

export interface StudioStoreTransport {
  set(key: string, value: string): void;
  remove(key: string): void;
}

const memory = new Map<string, string>();
const server = new Map<string, string>();
let transport: StudioStoreTransport | null = null;

type PersonalUsers = Record<string, Record<string, string>>;

/** Name beim Laden der Seite; meldet sich in einem anderen Tab jemand anders an, bleibt dieser Tab bei seinem. 
 * P-2: Bevorzugt Session-Identity (pro Tab/Session) für Multi-Account-Trennung, 
 * fällt auf Cookie-Name zurück für Backward Compat. */
let personalUser: string | null = null;
function personalOwner(): string {
  // P-2: Session-Identity (pro Tab/Session) hat Vorrang für Multi-Account-Trennung
  const sessionId = getSessionIdentity();
  if (sessionId) {
    // Session-spezifischer Key: erlaubt Multi-Account in verschiedenen Tabs
    return `session:${sessionId}`;
  }
  // Fallback: Cookie-Name (Browser-weit, Backward Compat)
  personalUser ??= typeof document === 'undefined' ? '' : studioNameFromCookies(document.cookie).toLowerCase();
  return personalUser;
}

function readPersonalUsers(): PersonalUsers {
  const users: PersonalUsers = Object.create(null);
  try {
    const parsed = JSON.parse(globalThis.localStorage?.getItem(PERSONAL_STORE) ?? 'null') as { users?: unknown } | null;
    if (!parsed || typeof parsed.users !== 'object' || !parsed.users) return users;
    for (const [name, entries] of Object.entries(parsed.users)) {
      if (!entries || typeof entries !== 'object') continue;
      const clean: Record<string, string> = {};
      for (const key of PERSONAL_KEYS) {
        const value = (entries as Record<string, unknown>)[key];
        if (typeof value === 'string' && value.length <= MAX_PERSONAL_VALUE) clean[key] = value;
      }
      users[name] = clean;
    }
  } catch { /* gesperrt oder beschädigt – dann gelten die Standardwerte */ }
  return users;
}

let personalLoaded = false;
function loadPersonal(): void {
  if (personalLoaded) return;
  personalLoaded = true;
  const owner = personalOwner();
  if (!owner) return;
  for (const [key, value] of Object.entries(readPersonalUsers()[owner] ?? {})) if (!memory.has(key)) memory.set(key, value);
}

function savePersonal(key: string, value: string | null): void {
  const owner = personalOwner();
  if (!owner || (value !== null && value.length > MAX_PERSONAL_VALUE)) return;
  try {
    const users = readPersonalUsers();
    const mine = { ...users[owner] };
    if (value === null) delete mine[key];
    else mine[key] = value;
    // Zuletzt geänderter Name steht hinten; der älteste fällt zuerst heraus.
    delete users[owner];
    const rest = Object.entries(users).slice(-(MAX_PERSONAL_USERS - 1));
    globalThis.localStorage?.setItem(PERSONAL_STORE, JSON.stringify({ v: 1, users: Object.fromEntries([...rest, [owner, mine]]) }));
  } catch { /* privater Modus/voll – gilt dann nur bis zum Neuladen */ }
}

/** Verbindung zum Server-Speicher (src/utils/studioStoreSync.ts). */
export function setStudioStoreTransport(t: StudioStoreTransport | null): void {
  transport = t;
}

/** Localer Crash-Recovery-Puffer für MEMORY_ONLY_KEYS (P-3). */
const CRASH_RECOVERY_KEY = 'audiomonastry_crash_recovery';
const CRASH_RECOVERY_VERSION = 1;

/** Schreibt den lokalen Puffer (sessionStorage für Session-Überleben, fallback memory). */
function writeCrashRecovery(): void {
  try {
    const entries: Record<string, string> = {};
    for (const [key, value] of memory) {
      if (!PERSONAL_KEYS.includes(key)) entries[key] = value;
    }
    if (Object.keys(entries).length === 0) return;
    const payload = { v: CRASH_RECOVERY_VERSION, entries, ts: Date.now() };
    globalThis.sessionStorage?.setItem(CRASH_RECOVERY_KEY, JSON.stringify(payload));
  } catch { /* sessionStorage blockiert/voll – bleibt im Memory, besser als nichts */ }
}

/** Liest den lokalen Puffer und stellt memory wieder her. */
function readCrashRecovery(): void {
  try {
    const raw = globalThis.sessionStorage?.getItem(CRASH_RECOVERY_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { v?: number; entries?: Record<string, string>; ts?: number };
    if (parsed?.v !== CRASH_RECOVERY_VERSION) return;
    for (const [key, value] of Object.entries(parsed.entries ?? {})) {
      if (typeof value === 'string' && !memory.has(key)) memory.set(key, value);
    }
    // Puffer nach erfolgreicher Wiederherstellung löschen
    globalThis.sessionStorage?.removeItem(CRASH_RECOVERY_KEY);
  } catch { /* ignore */ }
}

/** Entfernt den Puffer nach erfolgreicher Server-Sync-Bestätigung. */
export function clearCrashRecovery(): void {
  try { globalThis.sessionStorage?.removeItem(CRASH_RECOVERY_KEY); } catch { /* ignore */ }
}

/** Wiederherstellung beim Start aufrufen (vor Server-Sync). */
export function recoverFromCrash(): void {
  readCrashRecovery();
}

/** Auto-Persist bei jeder storageSet/storageRemove für Memory-Only Keys. */
function persistCrashRecoiveryIfNeeded(key: string): void {
  if (!PERSONAL_KEYS.includes(key) && (MEMORY_ONLY_KEYS.some(k => k.endsWith('*') ? key.startsWith(k.slice(0, -1)) : key === k))) {
    writeCrashRecovery();
  }
}

/** Vorgeladene bzw. von anderen Geräten geänderte Server-Einträge übernehmen. */
export function applyServerStore(entries: Record<string, string | null>): void {
  for (const [key, value] of Object.entries(entries)) {
    if (value === null) server.delete(key);
    else if (typeof value === 'string') server.set(key, value);
  }
}

export function storageGet(key: string): string | null {
  if (PERSONAL_KEYS.includes(key)) loadPersonal();
  return (isMemoryOnlyKey(key) ? memory.get(key) : server.get(key)) ?? null;
}

export function storageSet(key: string, value: string): void {
  if (isMemoryOnlyKey(key)) {
    const personal = PERSONAL_KEYS.includes(key);
    if (personal) loadPersonal();
    if (personal && memory.get(key) !== value) savePersonal(key, value);
    memory.set(key, value);
    persistCrashRecoiveryIfNeeded(key);
    return;
  }
  if (server.get(key) === value) return;
  server.set(key, value);
  transport?.set(key, value);
}

export function storageRemove(key: string): void {
  if (isMemoryOnlyKey(key)) {
    memory.delete(key);
    persistCrashRecoiveryIfNeeded(key);
    if (PERSONAL_KEYS.includes(key)) savePersonal(key, null);
    return;
  }
  if (!server.has(key)) return;
  server.delete(key);
  transport?.remove(key);
}

export function storageGetJson<T>(key: string): T | null {
  const raw = storageGet(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function storageSetJson(key: string, value: unknown): void {
  try {
    storageSet(key, JSON.stringify(value));
  } catch {
    /* nicht serialisierbar – ignorieren */
  }
}

/**
 * AUDIT-2026-10-30-P0-002: Version der einmaligen Uebernahme alter Geraetedaten.
 * Der Marker selbst liegt NICHT auf dem Geraet (Betreiber: nichts auf den
 * Geraeten), sondern versioniert im Studio-Speicher
 * (`audiomonastry_legacy_migration`, siehe studioStoreSync.ts) und haelt fest,
 * welche Schluessel dieses Geraet bereits uebernommen hat.
 */
export const LEGACY_MIGRATION_VERSION = 1;

export interface LegacyLocalStorageRead {
  /** Studio-Schluessel (Server): duerfen migriert werden. */
  entries: Record<string, string>;
  /** Geraetebezogene Schluessel: nur Arbeitsspeicher, nie Server. */
  memoryOnly: Record<string, string>;
  /** localStorage nicht lesbar (blockiert) – dann darf nichts geloescht werden. */
  blocked: boolean;
}

/**
 * Einmalige Uebernahme alter Geraetedaten: LIEST localStorage nur.
 * Gelöscht wird erst, wenn der Server den uebernommenen Stand bestaetigt hat
 * (`purgeLegacyLocalStorage`). Vorher gab diese Funktion localStorage sofort
 * frei – ein Reload vor dem Session-Join loeschte den Altbestand, ohne dass er
 * je beim Server ankam.
 */
export function readLegacyLocalStorage(): LegacyLocalStorageRead {
  const out: LegacyLocalStorageRead = { entries: {}, memoryOnly: {}, blocked: false };
  try {
    const ls = globalThis.localStorage;
    if (!ls) return out;
    const keys: string[] = [];
    for (let i = 0; i < ls.length; i += 1) {
      const key = ls.key(i);
      if (key && key !== PERSONAL_STORE) keys.push(key);
    }
    for (const key of keys) {
      const value = ls.getItem(key);
      if (value === null) continue;
      if (isMemoryOnlyKey(key)) out.memoryOnly[key] = value;
      else out.entries[key] = value;
    }
  } catch {
    out.blocked = true;
  }
  return out;
}

/** Entfernt die uebernommenen Schluessel – nur nach Server-Bestaetigung. */
export function purgeLegacyLocalStorage(keys: readonly string[]): void {
  try {
    const ls = globalThis.localStorage;
    if (!ls) return;
    for (const key of keys) {
      ls.removeItem(key);
    }
  } catch { /* blockiert – beim naechsten Start erneut */ }
}

/** sessionStorage enthaelt nur Geraete-Krimskrams; erst nach Bestaetigung leeren. */
export function purgeLegacySessionStorage(): void {
  try {
    globalThis.sessionStorage?.clear();
  } catch { /* ignore */ }
}

/** Nur für Tests: beide Speicher leeren. */
export function resetStorageForTests(): void {
  memory.clear();
  server.clear();
  transport = null;
  personalUser = null;
  personalLoaded = false;
}
