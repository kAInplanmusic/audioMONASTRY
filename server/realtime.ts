/**
 * audioMONASTRY · Echtzeit-Schicht (ARCH-P2-002, Socket-/Session-Schicht)
 * =====================================================================
 * Letzter Schritt der server.ts-Zerlegung: Socket.io-Signalisierung, Session-
 * Raum-Verwaltung, Locks, Plugin-State-Relay, Main-Out-Ownership, Telemetrie und
 * der optionale Mediasoup-SFU. Das war ueber 600 Zeilen in `startServer` - und
 * damit Code, der nur ueber den Modulscope von server.ts an Session, Audit und
 * Metriken kam.
 *
 * Die Schicht bekommt alles, was sie benutzt, als `deps` - sie kennt server.ts
 * nicht mehr. Umgekehrt bleibt server.ts die Komposition: app/HTTP, Routen und
 * Start/Stop.
 *
 * Rueckgabe: nur `io` (fuer `serverIo`-Zugriffe der Routen) und der
 * Verbindungszaehler. Der Zaehler liegt absichtlich HIER: er beschreibt genau
 * das, was dieses Modul verwaltet (offene Socket-Verbindungen).
 *
 * F8-Fix (Ghost-Sockets, docs/FIXPLAN_2026-09-20_externer_apptest.md):
 * Der Zaehler ist kein freistehendes `let` mehr, sondern wird aus dem
 * Socket.io-Registry abgeleitet; die Liveness je Socket und der idle-basierte
 * Sweep liegen in `./socketLiveness.ts` (mit Stub-Sockets testbar). Damit kann
 * `/api/online` nach abgebrochenen Verbindungen nicht mehr bei 3 stehen bleiben,
 * waehrend 1 Client verbunden ist.
 */
import { studioNameFromCookies } from '../src/core/session/studioName';
import http from 'node:http';
import { registerMonitorSignaling } from './monitorSignaling';
import { PluginTakeoverCoordinator } from './pluginTakeover';
import { attachDjHandoff } from './djHandoff';
import { isListenerMode, normalizeSessionMode } from '../src/core/session/listenerMode';
import { verifySfuTicket, validSfuSessionId } from './sfuTicket';
import { extractSubFromSessionToken } from '../src/core/session/studioSession';
import { buildPluginStateRelayPayload } from '../src/core/session/pluginStateRelay';
import { canResetWatchdog, isWatchdogChannel, watchdogPluginOf } from '../src/core/audio/live/watchdogNotice';
import { CAPTURE_RELAY_EVENT, routeCaptureRelay, mergeCapturedInputs, type CapturePatternStateMessage, type CaptureSuggestionState, type CaptureRelayInput } from '../src/core/capture/captureRelay';
import {
  canControlMainOut,
  MIXER_NEVER_CLOSES,
  validateMainOutPayload,
} from '../src/core/session/mainOutGuard';
import { getAiOperatingMode, onAiOperatingModeChange } from '../src/core/ai/aiGate';
import { MIXER_HOLDER_KEYS, VISUALS_SWITCH_KEY } from '../src/core/visual/visualsSwitch';
import { assignSessionSlots } from '../src/core/session/sessionSlots';
import {
  PluginLockSocketSchema,
  PluginLockTransferSocketSchema,
  PluginStateSocketSchema,
} from "../shared/schemas";
import { createRedisKeyValueStore } from '../src/core/persistence/redisKeyValueStore';
import { attachRedisSocketAdapter, type SocketAdapterHandle } from './socketAdapter.ts';
import { createPluginLockStoreFromEnv, SharedLockStoreRequiredError, type PluginLockStoreHandle } from './lockStore.ts';
import { FileSessionPersistence, resolveSessionStateFile } from './fileSessionPersistence';
import { normalizeEndpointMode, sanitizeEndpointReport, type EndpointReport } from '../src/core/session/sessionEndpoints';
import type { SessionRuntime } from './sessionRuntime.ts';
import {
  createSocketLivenessMonitor,
  type SocketLivenessEvaluation,
  type SocketLivenessMonitor,
} from './socketLiveness.ts';
import { resolveSfuAnnouncedIp } from './sfuNetwork.ts';
import { normalizeSfuSignalingPath } from './webrtcConfig.ts';
import { captureHolderWrite, commitCapturedAutomation, sanitizeAutomatedValues } from '../src/core/automation/captureAutomation';
import { sanitizeTempoMap } from '../src/core/audio/live/meter';
import { parseSharedClock, SHARED_CLOCK_SECTION } from '../src/core/audio/live/sharedTransportClock';

/**
 * Was injiziert wird, ist genau das, was server.ts zur Laufzeit besitzt:
 * die Session-Laufzeit, das Audit-Log, die Main-Out-Aufloesung und die
 * Auth-Konfiguration. Alles Rein-Funktionale (Schemas, Guard-Pruefungen,
 * Listener-Modus, Relay-Vertrag, Redis-Adapter) wird direkt importiert - es ist
 * zustandslos und braucht keine Verdrahtung.
 */
/**
 * Antwort auf einen Clock-Ping: t0 kommt vom Client, t1/t2 sind Serverzeit
 * (reines Echo ohne Zustand - siehe `socket.on('clock-ping')`).
 */
/**
 * Obergrenze einer Sitzung.
 *
 * Vier ist eine Auslegungsgrenze des Full-Mesh: bei vier Teilnehmern sind es
 * sechs Verbindungen, und die traegt ein Browser noch. Darueber waechst der
 * Aufwand quadratisch (n*(n-1)/2), und die Hoerqualitaet bricht ein.
 *
 * Hier auf Modulebene und exportiert, aus zwei Gruenden:
 *   * Es gibt genau EINE Zahl. Vorher stand sie als lokales const in
 *     createRealtimeHub - aenderbar an einer Stelle, aber von aussen unsichtbar.
 *   * Sie ist damit pruefbar. Bis zum 2026-09-24 gab es KEINEN Test, der die
 *     Grenze belegte; sie war eine Behauptung in einer Kommentarzeile.
 *
 * Hoer-Modi (master-out/visual-out) zaehlen ausdruecklich NICHT mit: das sind
 * Ausspielwege an PA und Beamer, keine Teilnehmer (Szenario: vier iPads plus
 * Laptop und Beamer).
 */
export const MAX_SESSION_USERS = 4;

/**
 * Darf dieser Beitritt noch angenommen werden?
 *
 * Reine Funktion, damit die Entscheidung ohne Socket pruefbar ist. `andere` ist
 * die Zahl der BEREITS anwesenden Teilnehmer OHNE den Beitretenden.
 *
 * Die Trennung ist Absicht: erst entscheiden, dann Daten ausliefern. Wer
 * abgewiesen wird, darf vorher keine Locks und keinen Sitzungszustand gesehen
 * haben - sonst ist die Grenze eine Hoeflichkeitsfloskel.
 */
/** Session edit authority is intentionally distinct from socket authentication.
 * Output-only endpoints may join the room to receive media, but never edit.
 * Membership is revoked as soon as leave-session clears the socket identity.
 */
export interface SessionSocketIdentity {
  sessionRoom?: unknown;
  sessionUserId?: unknown;
  sessionMode?: unknown;
  sessionRole?: unknown;
}
export function canJoinSessionSocket(data: SessionSocketIdentity | null | undefined): boolean {
  return !data?.sessionRoom;
}
export function canMutateSessionSocket(data: SessionSocketIdentity | null | undefined): boolean {
  return data?.sessionRoom === 'studio-session'
    && data.sessionMode === 'member'
    && typeof data.sessionUserId === 'string'
    && data.sessionUserId.trim().length > 0;
}
/**
 * Raum nur für die Nutzer einer Session. Ausgabegeräte (/master-out, /visual-out)
 * stehen nicht darin: sie brauchen nur Mitglieder, Mixer-Halter und den
 * Verbindungsaufbau – keine Einstellungen, keinen Studio-Speicher, keine
 * KI-Freigaben (AM-13).
 */
const editorsRoom = (roomId: string): string => `session-editors:${roomId}`;
export function clearSessionSocketIdentity(data: SessionSocketIdentity): void {
  delete data.sessionRoom;
  delete data.sessionUserId;
  delete data.sessionMode;
  delete data.sessionRole;
}

export function sessionCapacityCheck(
  andere: number,
  mode: string = 'member',
  max: number = MAX_SESSION_USERS,
): { erlaubt: boolean; grund: 'OK' | 'SESSION_FULL' } {
  // Ausspielwege sind keine Teilnehmer.
  if (mode === 'master-out' || mode === 'visual-out') return { erlaubt: true, grund: 'OK' };
  if (andere >= max) return { erlaubt: false, grund: 'SESSION_FULL' };
  return { erlaubt: true, grund: 'OK' };
}

export function buildClockPong(data: unknown, serverTime: number): { t0: number; t1: number; t2: number } {
  const raw = Number((data as { t0?: unknown })?.t0 ?? Number.NaN);
  return { t0: Number.isFinite(raw) ? raw : 0, t1: serverTime, t2: serverTime };
}

export interface RealtimeDeps {
  sessionRuntime: SessionRuntime;
  addServerAudit: (userId: string, role: string, action: string, ok: boolean, target?: string) => void;
  resolveSessionMainOutUserId: () => string;
  pluginLockTtlMs: number;
  /** So lange behält ein Halter nach einem Verbindungsabriss seine Plugins (Standard 25 s, 0 = sofort frei). */
  reconnectGraceMs?: number;
  studioTokenMissing: boolean;
  studioAuthOpen: boolean;
  studioAccessToken: string;
  studioSessionSecret: string;
  safeTokenEqual: (a: string, b: string) => boolean;
  looksLikeStudioSession: (token: string) => boolean;
  verifyStudioSession: (token: string, secret: string) => Promise<boolean>;
  log?: (message: string) => void;
  warn?: (message: string, error?: unknown) => void;
  /**
   * RT-AUDIT-P1-015: Mitgliederzahl der Studio-Session (ohne Listener) nach
   * jedem Join/Leave/Disconnect. server.ts hängt hier das Brain-Warmhalten an
   * (fleetWake.onStudioPresence). Optional, damit Tests ohne Flotte laufen.
   */
  onPresenceChange?: (members: number) => void;
  /**
   * FLEET-P1-001: Ein Plugin wurde gestartet (Lock geholt oder Modus nicht OFF).
   * server.ts hängt hier den Pod-Start-Trigger an (stemMONK → RP5 stems).
   * Optional; Fehler stören den Socket-Pfad nie.
   */
  onPluginActivity?: (pluginId: string) => void;
  /** Der Mixer-Halter hat den Visuals-Schalter bewegt (Stand steht im Studio-Speicher). */
  onVisualsSwitch?: () => void;
  /**
   * AUDIT-2026-12-02 (Kill-Switch-Sockellücke): Ist der Wartungsschalter aktiv,
   * nimmt der Handshake keine NEUEN Socket-Verbindungen mehr an
   * (`maintenance`). Bereits verbundene Clients bleiben bestehen, damit sie
   * ihren Zustand weiter spiegeln und sauber speichern können. Optional; ohne
   * Angabe ist der Schalter aus.
   */
  maintenanceActive?: () => boolean;
}

export interface RealtimeHub {
  getSfuHealth(): { enabled: boolean; ready: boolean; scope: string };
  io: any;
  getActiveSocketConnections(): number;
  /**
   * BEFUND 2026-10-06: Vergibt den mixerMONK-Halter neu, nachdem ein
   * Session-Reset den Zustand ausgetauscht hat. `ensureMixerHolder` laeuft
   * sonst nur beim Socket-Beitritt; ein bereits verbundener Client bliebe ohne
   * Halter, und der Mixer zeigt nur "Wird gerade vergeben." (81 px) statt
   * seiner Bedienflaeche. Liefert den neuen Halter oder `null`.
   */
  ensureMixerHolderNow(): string | null;
  /**
   * Ergebnis des letzten Socket-Sweeps (F8): Geister/idle/online. `null`, solange
   * noch kein Sweep lief. Reine Diagnose — die Ops-Routen zeigen damit, dass der
   * Messwert aus dem Registry kommt und wie viele Geister entfernt wurden.
   */
  socketLiveness(): SocketLivenessEvaluation | null;
  /**
   * P1-007/P1-008: gibt die Redis-Verbindungen (Socket.io-Adapter und
   * Lock-Store) frei. Idempotent, best effort, laesst Sockets/HTTP unberuehrt.
   */
  close(): Promise<void>;
}

/** So lange darf ein belegter Main-Ausgang für seine Antwort brauchen, wenn ein zweites Gerät die Adresse will. */
const OUTPUT_PROBE_TIMEOUT_MS = 3_000;

const answersOutputProbe = async (holder: any): Promise<boolean> => {
  try {
    await holder.timeout(OUTPUT_PROBE_TIMEOUT_MS).emitWithAck('output-probe');
    return true;
  } catch {
    return false;
  }
};

export async function createRealtimeHub(server: http.Server, deps: RealtimeDeps): Promise<RealtimeHub> {
  const sfuHealth = { enabled: process.env.ENABLE_SFU?.trim() === '1', ready: false, scope: 'local worker/router; WAN media reachability not attested' };
  let closeSfu: () => void = () => {};
  const {
    sessionRuntime,
    addServerAudit,
    resolveSessionMainOutUserId,
    pluginLockTtlMs,
    reconnectGraceMs = 25_000,
    studioTokenMissing,
    studioAuthOpen,
    studioAccessToken,
    studioSessionSecret,
    safeTokenEqual,
    looksLikeStudioSession,
    verifyStudioSession,
  } = deps;
  const log = deps.log ?? ((message: string) => console.log(message));
  /** Flotte, KI-Betriebsart und Visuals schaltet nur der Mixer-Halter (Betreiber 2026-12-29). */
  const mayControlFleet = (data: any): boolean => {
    const userId = String(data?.sessionUserId ?? '');
    return Boolean(userId) && sessionRuntime.session.lockOwner('mixer') === userId;
  };
  const onVisualsSwitch = (): void => {
    try { deps.onVisualsSwitch?.(); } catch (e) { warn('[visuals] Schalter:', (e as Error).message); }
  };
  const aiSwitchState = () => ({ mode: getAiOperatingMode() });
  /** R17: one takeover coordinator per session room, shared by all its sockets. */
  const takeoverCoordinators = new Map<string, PluginTakeoverCoordinator>();
  // Nummer/Farbe je Nutzer (sessionSlots.ts), gilt für alle Verbindungen dieser Session.
  const sessionSlots = new Map<string, number>();
  const notifyPresence = (members: number): void => {
    try {
      deps.onPresenceChange?.(members);
    } catch (e) {
      // Das Warmhalten darf den Session-Ablauf nie stören.
      console.warn('[signaling] onPresenceChange fehlgeschlagen:', (e as Error).message);
    }
  };
  const warn = deps.warn ?? ((message: string, error?: unknown) => console.warn(message, error ?? ''));
  /** Debounce-Cache für notifyPluginActivity: pro (sessionRoom, pluginId) nur einmal pro Fenster feuern. */
  const pluginActivityDebounce = new Map<string, number>();
  const PLUGIN_ACTIVITY_DEBOUNCE_MS = 5_000; // 5 Sekunden
  const notifyPluginActivity = (sessionRoom: string, pluginId: string): void => {
    const key = `${sessionRoom}:${pluginId}`;
    const now = Date.now();
    const last = pluginActivityDebounce.get(key) ?? 0;
    if (now - last < PLUGIN_ACTIVITY_DEBOUNCE_MS) return;
    pluginActivityDebounce.set(key, now);
    try {
      deps.onPluginActivity?.(pluginId);
    } catch (e) {
      console.warn('[signaling] onPluginActivity fehlgeschlagen:', (e as Error).message);
    }
  };

  /**
   * Offene Socket-Verbindungen (Anzeige in den Ops-Metriken).
   *
   * F8-Fix: KEIN freistehender Zähler mehr. Der Messwert wird aus dem
   * Socket-Registry abgeleitet (`socketLiveness.online()`), der Sweep unten
   * räumt Reste abgebrochener Verbindungen weg. Beleg: FIXPLAN F8 — `/api/online`
   * meldete 3 Clients bei 1 echten.
   */
  // --- WebRTC Socket.io signaling (same origin as the app) ---
  const IDLE_TIMEOUT_MS = Number(process.env.SIGNALING_IDLE_TIMEOUT_MS || 20 * 60 * 1000);
  // Sweep-Intervall: 30 s. Bewusst intervallgetrieben (kein Busy-Loop) — der
  // Messwert selbst hängt nicht am Sweep, nur das Aufräumen der Idle-Sockets.
  const SWEEP_INTERVAL_MS = Math.max(1_000, Number(process.env.SIGNALING_SOCKET_SWEEP_MS || 30_000));

  const ALLOWED_ORIGINS = (process.env.SIGNALING_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  // '*' muss als Wildcard durchgereicht werden (Array ['*'] matcht keine Origins).
  const CORS_ORIGIN: any = ALLOWED_ORIGINS.includes('*')
    ? '*'
    : ALLOWED_ORIGINS.length > 0
      ? ALLOWED_ORIGINS
      : false;

  let io: any = null;
  /**
   * P1-007/P1-008: Handles der optionalen Redis-Verbindungen (nur mit REDIS_URL
   * gesetzt). Sie werden hier gehalten, damit `close()` sie beim Shutdown
   * freigeben kann - ohne dass server.ts die beiden Helferschnittstellen kennen muss.
   */
  let socketAdapterHandle: SocketAdapterHandle | null = null;
  let lockStoreHandle: PluginLockStoreHandle | null = null;

  /**
   * Liveness/Sweep (F8): Die Hülle kennt socket.io nicht — sie fragt das Registry
   * über den Getter ab (der `io` erst zur Laufzeit liest) und trennt über den
   * Callback. Deshalb kann sie VOR `io` angelegt werden und ist mit Stubs ohne
   * Netz testbar (tests/socketLiveness.test.ts).
   */
  const socketLiveness: SocketLivenessMonitor = createSocketLivenessMonitor({
    getRegistry: () => io?.sockets?.sockets?.values?.() ?? [],
    disconnect: (id: string) => {
      try {
        io?.sockets?.sockets?.get?.(id)?.disconnect?.(true);
      } catch (e) {
        warn('[signaling] Socket-Sweep: Trennen fehlgeschlagen:', (e as Error).message);
      }
    },
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    sweepIntervalMs: SWEEP_INTERVAL_MS,
    log: (message: string) => log(message),
  });
  socketLiveness.start();

  try {
    const { Server } = (await import('socket.io')) as any;
    io = new Server(server, {
      cors: {
        origin: CORS_ORIGIN,
        methods: ['GET', 'POST'],
      },
      path: '/webrtc-signaling',
    });
    // `io` wird als Hub-Rueckgabe veroeffentlicht (server.ts setzt `serverIo`).

    // P-11: Handshake-Auth + Origin-Prüfung. Mit studioAccessToken müssen
    // Clients das `studio`-Cookie (vom Portal gesetzt) mitschicken.
    io.use(async (socket: any, next: (err?: Error) => void) => {
      const origin = String(socket.handshake?.headers?.origin ?? '');
      if (
        ALLOWED_ORIGINS.length > 0 &&
        !ALLOWED_ORIGINS.includes('*') &&
        origin &&
        !ALLOWED_ORIGINS.includes(origin)
      ) {
        return next(new Error('origin-not-allowed'));
      }
      // AUDIT-2026-12-02: Wartungszustand – keine neuen Verbindungen.
      if (deps.maintenanceActive?.()) {
        return next(new Error('maintenance'));
      }
      // P0-Security: fail-closed – ohne Studio-Token und ohne expliziten
      // Dev-/Test-Modus keine Signalisierung/WebRTC.
      if (studioTokenMissing) {
        return next(new Error('server-not-configured'));
      }
      if (!studioAuthOpen) {
        const cookie = String(socket.handshake?.headers?.cookie ?? '');
        const m = cookie.match(/(?:^|;\s*)studio=([^;]+)/);
        const token = String(socket.handshake?.auth?.token ?? '') ||
          String(socket.handshake?.headers?.['x-studio-token'] ?? '') ||
          (m ? decodeURIComponent(m[1]) : '');
        const masterOk = Boolean(token) && safeTokenEqual(token, studioAccessToken);
        // SEC-P2-002: zusätzlich das kurzlebige Portal-Session-Token akzeptieren.
        const sessionOk = !masterOk && Boolean(token) && looksLikeStudioSession(token)
          && (await verifyStudioSession(token, studioSessionSecret));
        if (!masterOk && !sessionOk) {
          return next(new Error('unauthorized'));
        }
        // DB-003: Session-Token sub-Claim an den Socket-Data speichern.
        // Der sub-Claim ist die serverautoritative Identität – join-session
        // liest userId NIE mehr vom Client-Payload, sondern aus diesem Feld.
        if (sessionOk) {
          const sub = extractSubFromSessionToken(token);
          if (sub) (socket.data as any).sessionSub = sub;
        }
      }
      next();
    });

    // Multi-Instanz-Modus (P1-008): Mit REDIS_URL teilen sich alle App-Knoten
    // die Socket.io-Raeume. Der Adapter liegt in ./socketAdapter.ts - inklusive
    // Schema-Pruefung (S-9), Aufraeumen bei Verbindungsfehlern und `close()`.
    // OHNE REDIS_URL passiert hier nichts: der In-Memory-Adapter bleibt, die
    // Instanz ist und bleibt die einzige (Single-Instance-Default).
    const socketAdapter = await attachRedisSocketAdapter(io, {
      redisUrl: process.env.REDIS_URL,
      log,
      warn,
    });
    socketAdapterHandle = socketAdapter;
    let redisSessionActive = false;
    if (socketAdapter.active && socketAdapter.client) {
      try {
        // COLLAB-P0-001 + PERSIST-P1-003: Session-State, Locks UND Snapshots
        // liegen in Redis, damit Neustart/zweite Instanz nichts verlieren.
        // Best-effort: Fehler duerfen den Audio-/Signaling-Betrieb nicht stoeren.
        const { restored, snapshotRestored } = await sessionRuntime.restoreFromRedis(
          socketAdapter.client,
          createRedisKeyValueStore(socketAdapter.client),
        );
        const rev = sessionRuntime.session.revision;
        redisSessionActive = true;
        log(`Redis-Adapter aktiv (Socket.io Multi-Instanz). Session-State ${restored ? `wiederhergestellt (rev=${rev})` : snapshotRestored ? `aus Snapshot (rev=${rev})` : 'neu'}. Snapshots liegen in Redis.`);
      } catch (e) {
        warn('Redis-Adapter nicht aktiv:', (e as Error).message);
      }
    }
    // P1-007: Plugin-Locks in denselben Redis. Eigene Verbindung mit eigenem
    // Fallback - ein Lock-Store-Ausfall laesst den Adapter unangetastet und
    // umgekehrt. Ohne REDIS_URL kein Aufruf, kein Log, kein Verhalten.
    try {
      lockStoreHandle = await createPluginLockStoreFromEnv({ log, warn });
    } catch (e) {
      if (e instanceof SharedLockStoreRequiredError) throw e;
      // Darf den Socket-Aufbau nie verhindern: ohne Store bleiben die Locks
      // prozesslokal (wie vor diesem Ticket), aber sichtbar gemeldet.
      warn('[locks] Lock-Store nicht aufgebaut – Plugin-Locks bleiben prozesslokal:', (e as Error).message);
      lockStoreHandle = null;
    }
    if (lockStoreHandle?.store.kind === 'redis') {
      sessionRuntime.setLockStore(lockStoreHandle.store);
      // Der restoreFromRedis oben hat die Session ggf. ausgetauscht; die Locks
      // sind jetzt Sache des Stores - also einmal frisch einlesen.
      await sessionRuntime.refreshLocks().catch((e) => {
        warn('[locks] Lokale Lock-Sicht nicht aktualisiert:', (e as Error).message);
      });
      log(`[locks] Backend ${sessionRuntime.lockBackend()}: Plugin-Locks gelten instanzuebergreifend.`);
    }
    // RT-AUDIT-P1-008: ohne Redis den Session-Zustand in einer Datei sichern,
    // statt ihn nur im RAM zu halten (Neustart/Deploy = Totalverlust).
    if (!redisSessionActive) {
      const stateFile = resolveSessionStateFile();
      if (stateFile) {
        const { restored } = await sessionRuntime.restoreFromPersistence(
          new FileSessionPersistence(stateFile, (m) => warn(m)),
        );
        log(`[session] Datei-Persistenz aktiv (${stateFile}) – Zustand ${restored ? `wiederhergestellt (rev=${sessionRuntime.session.revision})` : 'neu'}.`);
      } else {
        warn('[session] KEINE Persistenz (kein Redis, SESSION_STATE_FILE=off/Test) – ein Neustart verliert Plugin-Settings und Studio-Store.');
      }
    }

    // Session-Ausgänge (Betreiber 2026-10-06): 1–4 Nutzer (UI im eigenen Format
    // und eigener Auflösung), EIN Main-Ausgang Ton (/master-out), EIN Main-
    // Ausgang Bild (/visual-out). Jedes Gerät meldet, was es ist; die Art folgt
    // dem Modus des Sockets (src/core/session/sessionEndpoints.ts).
    const endpointReports = new Map<string, EndpointReport>();
    // IDEA-2026-10-07-A-F1: zuletzt gespiegelter Capture-Vorschlag (Nachzügler
    // sehen ein offenes Fenster sofort; flüchtig, kein Persistenz-Zustand).
    let lastCaptureSuggestion: CaptureSuggestionState | null = null;
    // NEW for IDEA-2026-10-07-A-F2: gespeicherte Eingabe-Logs für Log-Anfragen
    let lastCaptureEvents: CaptureRelayInput[] | null = null;
    // Hör-Versatz des Senders der vorgehaltenen Eingaben (für die Nachreichung).
    let lastCaptureLagMs = 0;
    // IDEA-2026-10-07-A-F2: zuletzt gesendetes Engine-Kanal-Pattern (Session-
    // State; flüchtig). Neue Geräte (Sequencer- oder Capture-Halter) holen ihn
    // per pattern-request, bevor sie ihn ändern oder Main damit spielen.
    let lastCapturePattern: CapturePatternStateMessage | null = null;

    /** Halter mit gerade abgerissener Verbindung → Ablauf ihrer Nachfrist. */
    const reconnecting = new Map<string, ReturnType<typeof setTimeout>>();
    // „Für den DJ“: Vorschläge von dropMONK und Erzeugtes von voiceMONK/songMONK.
    const djHandoff = attachDjHandoff({
      sessionRuntime, canMutate: canMutateSessionSocket, audit: addServerAudit,
      broadcast: (event, value) => { io.to(editorsRoom('studio-session')).emit(event, value); },
    });
    io.on('close', () => djHandoff.close());
    io.on('connection', (socket: any) => {
      // F8-Fix: EIN Ort für die Liveness je Socket. Den Idle-Timer PRO Verbindung
      // gibt es nicht mehr — der Sweep trennt idle Sockets zentral (und räumt
      // Geister auf). `markSocketActivity()` ist der Ersatz für das frühere
      // `refreshIdleTimer()` an allen Aktivitätspunkten.
      socketLiveness.attach(socket.id);
      const markSocketActivity = () => socketLiveness.touch(socket.id);
      djHandoff.register(socket);

      socket.on('disconnect', () => {
        socketLiveness.detach(socket.id);
      });

      // S-2: Signaling-Relay mit Ziel-Validierung – es darf nur an Sockets
      // derselben Session geroutet werden (nie an fremde/ungültige Socket-IDs).
      const relayToSessionPeer = (event: string, data: any, payload: Record<string, unknown>): void => {
        const targetId = String(data?.target ?? '').trim();
        if (!targetId) return;
        const target = io.sockets.sockets.get(targetId);
        if (!target) return;
        const sameRoom = !!socket.data?.sessionRoom
          && target.data?.sessionRoom === socket.data.sessionRoom;
        if (!sameRoom) return;
        target.emit(event, payload);
      };

      socket.on('offer', (data: any) => {
        markSocketActivity();
        if (!data.offer) return;
        relayToSessionPeer('offer', data, { offer: data.offer, sender: socket.id, senderMode: socket.data?.sessionMode ?? 'member' });
      });
      socket.on('answer', (data: any) => {
        markSocketActivity();
        if (!data.answer) return;
        relayToSessionPeer('answer', data, { answer: data.answer, sender: socket.id });
      });
      socket.on('ice-candidate', (data: any) => {
        markSocketActivity();
        if (!data.candidate) return;
        relayToSessionPeer('ice-candidate', data, { candidate: data.candidate, sender: socket.id });
      });
      socket.on('activity', markSocketActivity);

      // Clock-Sync (NTP-artig): der Server spiegelt BEIDE Zeitstempel zurueck,
      // damit der Client den Offset zur Serveruhr rechnen kann (Live-Befund
      // 2026-09-19: die Kette existierte, aber niemand sendete je einen Ping -
      // syncCount blieb 0). Reines Echo: kein Zustand, kein Audit, keine Locks.
      socket.on('clock-ping', (data: unknown, ack?: (answer: unknown) => void) => {
        const answer = buildClockPong(data, Date.now());
        if (typeof ack === 'function') ack(answer);
        else socket.emit('clock-pong', answer);
      });

      // -------------------------------------------------------------------
      // Session-Verwaltung (EINE feste Session, max. 4 User) – Full-Mesh.
      //   Kein Raum-Erstellen/Beitreten: Jede App-Sitzung ist automatisch
      //   genau dieser eine Raum. 'join-session { userId }' → 'session-members'
      //   an den Neuen, 'peer-joined' an alle anderen; bei >4: 'session-full'.
      // -------------------------------------------------------------------
      const SESSION_ROOM_ID = 'studio-session';

      const sessionMembers = (room: string, excludeSocketId: string) => {
        const members: { socketId: string; userId: string; role: string }[] = [];
        const sockets = io.sockets.adapter.rooms.get(room);
        if (sockets) {
          for (const sid of sockets) {
            if (sid === excludeSocketId) continue;
            const s = io.sockets.sockets.get(sid);
            // Listener (Ghostuser 5/6) zählen NICHT als Session-Mitglieder.
            if (s?.data?.sessionUserId && !isListenerMode(normalizeSessionMode(s?.data?.sessionMode))) {
              members.push({ socketId: sid, userId: s.data.sessionUserId, role: s.data.sessionRole ?? 'guest' });
            }
          }
        }
        return members;
      };

      /**
       * COLLAB-P0-002: Mitgliederliste serverautoritativ an ALLE Session-Sockets
       * verteilen (jeder bekommt die Liste OHNE sich selbst). Vorher bekam nur der
       * Beitretende eine `session-members`-Nachricht; die anderen erfuhren eine
       * Änderung nur über `peer-joined` — ein Client, der beim Join noch nicht
       * zuhörte (Modul-Init vor React-Mount), blieb dauerhaft auf einem alten
       * Zähler stehen (live nachgestellt 2026-09-13).
       */
      /** Namen aus der Anmeldung, je Nutzerkennung (nur Anzeige). */
      const sessionNames = (room: string): Record<string, string> => {
        const names: Record<string, string> = {};
        for (const { socketId, userId } of sessionMembers(room, '')) {
          const name = studioNameFromCookies(io.sockets.sockets.get(socketId)?.handshake.headers.cookie);
          if (name) names[userId] = name;
        }
        return names;
      };

      const broadcastSessionMembers = (room: string): void => {
        const sockets = io.sockets.adapter.rooms.get(room);
        if (!sockets) return;
        const slots = Object.fromEntries(assignSessionSlots(sessionSlots, sessionMembers(room, '').map((m) => m.userId)));
        const names = sessionNames(room);
        for (const sid of sockets) {
          const s = io.sockets.sockets.get(sid);
          if (!s?.data?.sessionUserId) continue;
          const selfMode = normalizeSessionMode(s.data.sessionMode);
          s.emit('session-members', {
            roomId: SESSION_ROOM_ID,
            members: sessionMembers(room, sid),
            selfMode,
            mainOutUserId: resolveSessionMainOutUserId(),
            ...(isListenerMode(selfMode) ? {} : { slots, names }),
          });
        }
      };

      /** Alle Geräte im Raum in Beitrittsreihenfolge, mit ihrer letzten Meldung. */
      const sessionEndpointList = (room: string) => {
        const out: { socketId: string; userId: string; mode: string; report: EndpointReport | null }[] = [];
        const sockets = io.sockets.adapter.rooms.get(room);
        if (!sockets) return out;
        for (const sid of sockets) {
          const s = io.sockets.sockets.get(sid);
          if (!s?.data?.sessionUserId) continue;
          out.push({
            socketId: sid,
            userId: String(s.data.sessionUserId),
            mode: normalizeEndpointMode(normalizeSessionMode(s.data.sessionMode)),
            report: endpointReports.get(sid) ?? null,
          });
        }
        return out;
      };
      const broadcastEndpoints = (room: string): void => {
        io.to(editorsRoom(SESSION_ROOM_ID)).emit('session-endpoints', { roomId: SESSION_ROOM_ID, endpoints: sessionEndpointList(room) });
      };

      /** Alles, was ein Ausgabegerät vom Sitzungszustand bekommt: wer da ist und wer den Mixer hält. */
      const sendOutputSnapshot = (): void => {
        socket.emit('session-members', {
          roomId: SESSION_ROOM_ID,
          members: sessionMembers(`session:${SESSION_ROOM_ID}`, socket.id),
          selfMode: normalizeSessionMode(socket.data?.sessionMode),
          mainOutUserId: resolveSessionMainOutUserId(),
        });
      };

      registerMonitorSignaling(socket, {
        participants: () => [...io.sockets.sockets.values()].flatMap((peer: any) => {
          const data = peer.data;
          return data?.sessionUserId && data.sessionRoom && peer.rooms.has(`session:${data.sessionRoom}`)
            ? [{ socketId: peer.id, userId: String(data.sessionUserId), sessionId: String(data.sessionRoom), mode: String(data.sessionMode) }] : [];
        }),
        mainOutOwnerId: () => resolveSessionMainOutUserId(),
        emitTo: (socketId, event, payload) => { io.to(socketId).emit(event, payload); },
        onActivity: markSocketActivity,
        audit: (accepted, reason) => { addServerAudit(String(socket.data.sessionUserId ?? ''), 'member', 'MONITOR_SIGNAL', accepted, reason); },
      });

      socket.on('join-session', async (data: any) => {
        markSocketActivity();
        // DB-003: serverautoritative Identität aus dem sub-Claim des
        // Portal-Session-Tokens. Der Client darf den userId NIE diktieren.
        // Fallback: socket.id (nur Dev-/Testmodus, kein Session-Token).
        const tokenSub = String(socket.data?.sessionSub ?? '').trim();
        const userId = tokenSub || String(data?.userId ?? socket.id).trim();
        // MASTEROUTMAINSTREAM/VISUALOUTMAINSTREAM: eigener Listen-Modus – zählt
        // nicht zu den 4 Usern, sendet selbst nichts und bekommt die
        // Mitgliederliste, um den Host zu finden (Szenario: 4 iPads + Laptop an
        // der PA (/master-out) + Beamer (/visual-out)).
        const mode = normalizeSessionMode(data?.mode);
        const room = `session:${SESSION_ROOM_ID}`;
        // Fail closed on repeated join. In particular a socket must never
        // change userId/mode while its previous locks still exist.
        if (!canJoinSessionSocket(socket.data)) {
          socket.emit('session-join-denied', { roomId: SESSION_ROOM_ID, reason: 'already-joined' });
          return;
        }
        // KAPAZITAET ZUERST (2026-09-24): die Entscheidung faellt, BEVOR der
        // Raum betreten und BEVOR Locks oder Sitzungszustand gesendet werden.
        // Vorher bekam der fuenfte Beitretende den vollstaendigen Zustand und
        // danach die Absage - die Daten liefen also vor der Entscheidung.
        const vorhandene = sessionMembers(room, socket.id).length;
        const kapazitaet = sessionCapacityCheck(vorhandene, mode);
        if (!kapazitaet.erlaubt) {
          addServerAudit(userId, 'member', 'JOIN_REJECTED_SESSION_FULL', false, SESSION_ROOM_ID);
          socket.emit('session-full', { roomId: SESSION_ROOM_ID, max: MAX_SESSION_USERS, current: vorhandene });
          return;
        }

        // Main-Ausgänge (Betreiber 2026-10-06): genau EINE Adresse für Ton und
        // EINE für Bild; die erste Verbindung hält sie, jede weitere wird
        // abgewiesen (wie die 4-Nutzer-Grenze: vor Raum und Zustand). Meldet
        // sich der Halter nicht mehr (Gerät weg, Verbindung halb offen), wird
        // er getrennt, damit das Ersatzgerät die Adresse sofort bekommt.
        if (isListenerMode(mode)) {
          const outputHolder = (): any => [...(io.sockets.adapter.rooms.get(room) ?? [])]
            .map((sid) => (sid === socket.id ? null : io.sockets.sockets.get(sid)))
            .find((other) => !!other?.data?.sessionUserId && normalizeSessionMode(other.data.sessionMode) === mode);
          const holder = outputHolder();
          if (holder && !(await answersOutputProbe(holder))) {
            addServerAudit(String(holder.data?.sessionUserId ?? ''), 'member', 'OUTPUT_HOLDER_LOST', true, mode);
            holder.disconnect(true);
          }
          if (!socket.connected) return;
          // Während der Rückfrage kann sich etwas geändert haben: neu prüfen.
          if (!canJoinSessionSocket(socket.data)) {
            socket.emit('session-join-denied', { roomId: SESSION_ROOM_ID, reason: 'already-joined' });
            return;
          }
          if (outputHolder()) {
            addServerAudit(userId, 'member', 'OUTPUT_BUSY', false, mode);
            socket.emit('output-busy', { roomId: SESSION_ROOM_ID, mode });
            return;
          }
        }

        socket.data.sessionUserId = userId;
        socket.data.sessionRoom = SESSION_ROOM_ID;
        clearTimeout(reconnecting.get(userId));
        reconnecting.delete(userId);
        // Die serverautoritative Kennung (sub-Claim) sofort an den Client: jede
        // Halterpruefung im Browser vergleicht mit seiner eigenen Kennung. Ohne
        // diese Meldung hielt der Browser seine eigenen Plugins fuer fremd
        // (live 2026-12-13 nach der Anmeldung am App-Server). VOR dem Lock-Sync.
        socket.emit('session-identity', { userId });
        socket.data.sessionMode = mode;
        // ROLLENSYSTEM ENTFERNT: alle Session-User sind gleich; nur der
        // mixerMONK-Lock-Owner ist besonders (Main-Out).
        socket.data.sessionRole = 'member';
        addServerAudit(userId, 'member', mode === 'master-out' ? 'JOIN_MASTER_OUT' : mode === 'visual-out' ? 'JOIN_VISUAL_OUT' : 'JOIN_SESSION', true, SESSION_ROOM_ID);
        socket.join(room);
        if (!isListenerMode(mode)) socket.join(editorsRoom(SESSION_ROOM_ID));
        // P1-007: mit geteiltem Store die lokale Lock-Sicht VOR dem Sync frisch
        // holen - sonst bekaeme ein Beitretender den Stand dieser Instanz statt
        // den Stand der Session. Ohne REDIS_URL ist das ein No-op.
        await sessionRuntime.refreshLocks().catch(() => { /* lokale Sicht bleibt */ });
        if (isListenerMode(mode)) {
          // Nicht an die Session-Mitglieder ankündigen (kein peer-joined), damit
          // niemand Mikrofon-Tracks an den Listener schickt. Der Listener
          // initiiert seine Verbindung selbst zum Host und bekommt nur das dafür Nötige.
          sendOutputSnapshot();
          broadcastEndpoints(room);
          return;
        }
        // K-2: Aktive Locks an den neuen Teilnehmer synchronisieren (Legacy-Format).
        socket.emit('ai-switch', aiSwitchState());
        socket.emit('plugin-delegations', { records: sessionRuntime.delegations.all() });
        socket.emit('plugin-locks-sync', {
          roomId: SESSION_ROOM_ID,
          locks: sessionRuntime.legacyLockMap(),
        });
        // COLLAB-P0-001: vollständiger, serverautoritativer Snapshot für
        // Join/Reconnect – Revision + Modul-States + Locks + Sequenzen.
        {
          const snapshot = sessionRuntime.session.snapshot();
          socket.emit('session-state', {
            roomId: SESSION_ROOM_ID,
            revision: snapshot.revision,
            modules: snapshot.modules,
            locks: snapshot.locks,
            sequences: snapshot.sequences,
            serverTime: snapshot.serverTime,
            pluginSettings: snapshot.pluginSettings,
          });
        }
        socket.emit('plugin-undo-states', { states: sessionRuntime.undoHistory.all() });
        djHandoff.sendTo(socket);

        // IDEA-2026-10-07-A-F1: offenen Capture-Vorschlag an Nachzügler spiegeln.
        if (lastCaptureSuggestion?.status === 'open') {
          socket.emit(CAPTURE_RELAY_EVENT, { kind: 'suggestion', suggestion: lastCaptureSuggestion });
        }
        // IDEA-2026-10-07-A-F2: Engine-Pattern-Stand an Nachzügler spiegeln
        // (sonst baut die erste eigene Sendung auf baseRevision 0 auf und wird
        // als veraltet abgelehnt, obwohl niemand mehr daneben ist).
        if (lastCapturePattern) {
          socket.emit(CAPTURE_RELAY_EVENT, lastCapturePattern);
        }

        // COLLAB-P0-002: Erst dem Raum den neuen Peer ankündigen, dann allen
        // (inklusive dem Neuen) die autoritative Mitgliederliste schicken.
        socket.to(room).emit('peer-joined', { roomId: SESSION_ROOM_ID, socketId: socket.id, userId });
        broadcastSessionMembers(room);
        notifyPresence(sessionMembers(room, '').length);
        // Leeres Studio: hier läuft nichts mehr, was eine Nachfrist schützt (z. B. PC zu, am Handy weiter).
        if (sessionMembers(room, socket.id).length === 0) {
          for (const [gone, timer] of [...reconnecting]) {
            clearTimeout(timer);
            reconnecting.delete(gone);
            await endEditor(SESSION_ROOM_ID, gone).catch((e) => warn('[signaling] Locks nach Trennung nicht freigegeben:', (e as Error).message));
          }
        }
        void ensureMixerHolder(room).catch((e) => warn('[signaling] mixerMONK-Halter nicht vergeben:', (e as Error).message));
        broadcastEndpoints(room);
      });

      // K-2/K-5: Server-autoritative Plugin-Locks (Client bleibt optimistisch).
      socket.on('plugin-delegation-request', (data: any, ack?: (result: unknown) => void) => {
        if (!canMutateSessionSocket(socket.data)) { ack?.({ ok: false }); return; }
        const actor = String(socket.data.sessionUserId ?? '');
        const pluginId = typeof data?.pluginId === 'string' ? data.pluginId : '';
        try {
          if (data?.action === 'start') {
            const record = sessionRuntime.delegations.start(pluginId, actor);
            ack?.({ ok: true, record });
          } else if (data?.action === 'validate') {
            ack?.({ ok: sessionRuntime.delegations.valid({ pluginId, generationId: data.generationId }, actor, data.target) });
          } else if (data?.action === 'hand-back') {
            ack?.({ ok: sessionRuntime.delegations.handBack({ pluginId, generationId: String(data.generationId ?? '') }, actor) });
          } else if (data?.action === 'revoke') {
            const current = sessionRuntime.delegations.get(pluginId);
            if (!current || current.delegatedBy !== actor || current.generationId !== data.generationId) { ack?.({ ok: false }); return; }
            sessionRuntime.delegations.revoke(pluginId); ack?.({ ok: true });
          } else ack?.({ ok: false });
        } catch (error) { ack?.({ ok: false, error: (error as Error).message }); }
      });

      socket.on('plugin-lock', async (data: any) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const parsed = PluginLockSocketSchema.safeParse(data ?? {});
        if (!parsed.success) return;
        const senderUserId = String(socket.data?.sessionUserId ?? socket.id);
        const pluginId = parsed.data.pluginId;
        // P1-007: mit REDIS_URL entscheidet der geteilte Store, sonst (wie bisher)
        // die Session im eigenen Prozess.
        const acquired = await sessionRuntime.acquirePluginLock(pluginId, senderUserId);
        if (!acquired.ok) {
          socket.emit('plugin-lock-denied', { pluginId, lockedBy: acquired.lockedBy ?? null });
          return;
        }
        sessionRuntime.persist();
        const lock = { lockedBy: senderUserId, timestamp: Date.now(), ttl: pluginLockTtlMs };
        const revision = sessionRuntime.session.revision;
        socket.to(editorsRoom(roomId)).emit('plugin-lock', { pluginId, ...lock, revision });
        socket.emit('plugin-lock', { pluginId, ...lock, revision });
        if (pluginId === 'mixer') broadcastMainOutOwner(`session:${roomId}`);
        addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), 'PLUGIN_LOCK', true, pluginId);
        // FLEET-P1-001: OFF → STBY (Lock geholt) zählt als gestartet.
        notifyPluginActivity(roomId, pluginId);
      });
      // COLLAB-P0-004 (Teil 2): gezielte Uebergabe des Halters. Betreiberregel
      // 2026-09-17: der Halter kann mixerMONK an einen bestimmten Nutzer geben -
      // danach ist dieser der Einzige, der den Mainsound beeinflusst. Nur der
      // aktuelle Halter darf uebertragen; der Ziel-Nutzer muss im Raum sein.
      socket.on('plugin-lock-transfer', async (data: any) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const parsed = PluginLockTransferSocketSchema.safeParse(data ?? {});
        if (!parsed.success) {
          socket.emit('plugin-lock-transfer-denied', { reason: 'invalid' });
          return;
        }
        const { pluginId, toUserId } = parsed.data;
        const senderUserId = String(socket.data?.sessionUserId ?? socket.id);
        // Der Raumname traegt das Praefix 'session:' (siehe join-session: room = `session:${SESSION_ROOM_ID}`).
        // Ohne das Praefix findet sessionMembers keine Mitglieder - live aufgefallen 2026-09-17.
        const targetIsMember = sessionMembers(`session:${roomId}`, '').some((m) => m.userId === toUserId);
        if (!targetIsMember) {
          socket.emit('plugin-lock-transfer-denied', { pluginId, reason: 'target-not-in-session', lockedBy: await sessionRuntime.resolveLockOwner(pluginId) });
          return;
        }
        const result = await sessionRuntime.transferPluginLock(pluginId, senderUserId, toUserId);
        if (!result.ok) {
          socket.emit('plugin-lock-transfer-denied', {
            pluginId,
            reason: result.reason ?? 'invalid',
            lockedBy: result.lockedBy ?? null,
          });
          addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), 'PLUGIN_LOCK_TRANSFER', false, pluginId);
          return;
        }
        sessionRuntime.persist();
        const lock = { lockedBy: toUserId, timestamp: Date.now(), ttl: pluginLockTtlMs };
        const revision = sessionRuntime.session.revision;
        io.to(editorsRoom(roomId)).emit('plugin-lock', { pluginId, ...lock, revision });
        if (pluginId === 'mixer') broadcastMainOutOwner(`session:${roomId}`);
        addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), 'PLUGIN_LOCK_TRANSFER', true, pluginId);
      });
      // ARCH-#2: Broadcast-Callback für Lock-Ablauf (der Sweep laeuft in der
      // Session-Laufzeit und ruft ihn hier auf - io/room leben in diesem Scope).
      sessionRuntime.setLockExpiryBroadcaster((pluginId: string) => {
        io.to(editorsRoom(SESSION_ROOM_ID)).emit('plugin-unlock', {
          pluginId,
          lockedBy: null,
          reason: 'expired',
        });
        broadcastMainOutOwner(`session:${SESSION_ROOM_ID}`);
        if (pluginId === 'mixer') {
          void ensureMixerHolder(`session:${SESSION_ROOM_ID}`).catch((e) => warn('[signaling] mixerMONK-Halter nicht vergeben:', (e as Error).message));
        }
      });
      // P0-1 (revidiert): Main-Out-Owner bei jedem Lock-Wechsel an den Raum
      // broadcasten – die Clients spiegeln sonst einen veralteten Owner.
      const broadcastMainOutOwner = (roomId: string): void => {
        io.to(roomId).emit('main-out-owner', { userId: resolveSessionMainOutUserId(), ts: Date.now() });
      };
      // UI2-P0-001: mixerMONK hat immer genau einen Halter. Beim ersten Beitritt
      // bekommt ihn der Erste; verlaesst der Halter die Sitzung (oder laeuft sein
      // Lease ab), geht er an das am laengsten anwesende Mitglied. Die Raumliste
      // ist in Beitrittsreihenfolge (Socket.IO-Set), aeltester zuerst.
      const ensureMixerHolder = async (room: string, excludeSocketId = ''): Promise<void> => {
        // Wer nur kurz weg ist, bleibt Halter (steht hinten: neu bekommt den Mixer ein Anwesender).
        const memberIds = [...sessionMembers(room, excludeSocketId).map((m) => m.userId), ...reconnecting.keys()];
        // P1-007: mit REDIS_URL vergibt der geteilte Store den Halter; ohne
        // bleibt es bei der Session im eigenen Prozess (unveraendert).
        const assigned = await sessionRuntime.ensureLockHolder('mixer', memberIds);
        if (!assigned) return;
        sessionRuntime.persist();
        io.to(editorsRoom(SESSION_ROOM_ID)).emit('plugin-lock', {
          pluginId: 'mixer',
          lockedBy: assigned,
          timestamp: Date.now(),
          ttl: pluginLockTtlMs,
          revision: sessionRuntime.session.revision,
          reason: 'auto-holder',
        });
        broadcastMainOutOwner(room);
      };
      /** Endgültig weg: Übernahmen zurück, Locks frei, Mixer neu vergeben. */
      const endEditor = async (roomId: string, userId: string): Promise<void> => {
        try { await takeoverFor(roomId).handleDisconnect(userId); } catch { /* session may be gone */ }
        const released = await sessionRuntime.releaseUserLocks(userId);
        for (const pluginId of released) io.to(editorsRoom(roomId)).emit('plugin-unlock', { pluginId, userId, reason: 'disconnect' });
        sessionRuntime.persist();
        if (!released.includes('mixer')) return;
        broadcastMainOutOwner(`session:${roomId}`);
        await ensureMixerHolder(`session:${roomId}`);
      };
      socket.on('plugin-unlock', async (data: any) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const parsed = PluginLockSocketSchema.safeParse(data ?? {});
        if (!parsed.success) return;
        const senderUserId = String(socket.data?.sessionUserId ?? socket.id);
        const pluginId = parsed.data.pluginId;
        // UI2-P0-001: mixerMONK ist nicht schliessbar - der Halter kann ihn nur
        // uebergeben (plugin-lock-transfer), nicht freigeben.
        if (pluginId === 'mixer') {
          socket.emit('plugin-lock-denied', { pluginId, lockedBy: await sessionRuntime.resolveLockOwner(pluginId), reason: 'mixer-transfer-only' });
          return;
        }
        if (!await sessionRuntime.releasePluginLock(pluginId, senderUserId)) return;
        sessionRuntime.persist();
        socket.to(editorsRoom(roomId)).emit('plugin-unlock', { pluginId, userId: senderUserId, revision: sessionRuntime.session.revision });
        if (pluginId === 'mixer') broadcastMainOutOwner(`session:${roomId}`);
        addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), 'PLUGIN_UNLOCK', true, pluginId);
      });

      // one coordinator per session room; pending asks live only in memory
      // R17: DJ-Override. The DJ is the current mixerMONK holder; every request reads
      // that authority from the session again. A takeover is a normal lock transfer, so
      // the plugin settings (and with them the 12-band master values) carry over.
      const takeoverFor = (room: string) => {
        let coordinator = takeoverCoordinators.get(room);
        if (coordinator) return coordinator;
        coordinator = new PluginTakeoverCoordinator({
          ownerOf: id => sessionRuntime.session.lockOwner(id),
          isMember: userId => sessionMembers(`session:${room}`, '').some(member => member.userId === userId),
          transfer: (id, from, to) => sessionRuntime.transferPluginLock(id, from, to),
          acquire: (id, to) => sessionRuntime.acquirePluginLock(id, to),
          release: (id, from) => sessionRuntime.releasePluginLock(id, from),
          // AUDIT-2026-12-02: wie die R5-Delegation nur mit prozesslokalem Lock-Backend.
          singleCoordinator: () => sessionRuntime.lockBackend() === 'memory',
          onChange: event => {
            const room = SESSION_ROOM_ID;
            if (event.kind === 'ask' && event.request) {
              socket.server.to(editorsRoom(room)).emit('plugin-takeover-ask', {
                requestId: event.request.id, pluginId: event.request.pluginId,
                fromUserId: event.request.fromUserId, toUserId: event.request.toUserId, deadline: event.request.deadline, extended: event.request.extended,
              });
              return;
            }
            socket.server.to(editorsRoom(room)).emit('plugin-takeover-result', {
              pluginId: event.pluginId, fromUserId: event.fromUserId, toUserId: event.toUserId,
              outcome: event.outcome ?? (event.kind === 'returned' ? 'returned' : 'unknown'), at: Date.now(),
            });
            sessionRuntime.persist();
            socket.server.to(editorsRoom(room)).emit('plugin-locks-sync', { roomId: SESSION_ROOM_ID, locks: sessionRuntime.legacyLockMap() });
            // Broadcast full session-state so the new holder receives the module state (ON/OFF/AUTO_AI)
            // and plugin settings. The module state does not change on takeover, but the client
            // must have it to avoid defaulting to OFF.
            const snapshot = sessionRuntime.session.snapshot();
            socket.server.to(editorsRoom(room)).emit('session-state', {
              roomId: SESSION_ROOM_ID,
              revision: snapshot.revision,
              modules: snapshot.modules,
              locks: snapshot.locks,
              sequences: snapshot.sequences,
              serverTime: snapshot.serverTime,
              pluginSettings: snapshot.pluginSettings,
            });
          },
        });
        takeoverCoordinators.set(room, coordinator);
        return coordinator;
      };
      // canonical plugin ids are short: 'eq' has two characters, 'syntisampler' fifteen
      const takeoverTarget = (value: unknown): string | null =>
        typeof value === 'string' && /^[a-z][a-z0-9]{1,23}$/.test(value) && value !== 'mixer' ? value : null;

      socket.on('plugin-takeover-request', async (data: any, ack?: (result: unknown) => void) => {
        markSocketActivity();
        if (!canMutateSessionSocket(socket.data)) { ack?.({ ok: false, reason: 'forbidden' }); return; }
        const room = String(socket.data?.sessionRoom ?? SESSION_ROOM_ID);
        const pluginId = takeoverTarget(data?.pluginId);
        const senderUserId = String(socket.data?.sessionUserId ?? '');
        if (!pluginId || !senderUserId) { ack?.({ ok: false, reason: 'invalid' }); return; }
        const result = await takeoverFor(room).request(senderUserId, pluginId);
        addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), 'PLUGIN_TAKEOVER_REQUEST', result.outcome !== 'denied', `${pluginId}:${result.outcome}${result.reason ? ':' + result.reason : ''}`);
        ack?.(result);
      });
      const answerTakeover = async (data: any, accept: boolean, ack?: (result: unknown) => void) => {
        markSocketActivity();
        if (!canMutateSessionSocket(socket.data)) { ack?.({ ok: false }); return; }
        const room = String(socket.data?.sessionRoom ?? SESSION_ROOM_ID);
        const requestId = typeof data?.requestId === 'string' ? data.requestId : '';
        const senderUserId = String(socket.data?.sessionUserId ?? '');
        if (!requestId || !senderUserId) { ack?.({ ok: false }); return; }
        const result = await takeoverFor(room).answer(senderUserId, requestId, accept);
        addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), accept ? 'PLUGIN_TAKEOVER_ACCEPT' : 'PLUGIN_TAKEOVER_REJECT', result.ok, String(data?.pluginId ?? ''));
        ack?.(result);
      };
      socket.on('plugin-takeover-accept', (data: any, ack?: (result: unknown) => void) => { void answerTakeover(data, true, ack); });
      socket.on('plugin-takeover-reject', (data: any, ack?: (result: unknown) => void) => { void answerTakeover(data, false, ack); });
      socket.on('plugin-takeover-extend', (data: any, ack?: (result: unknown) => void) => {
        markSocketActivity();
        if (!canMutateSessionSocket(socket.data)) { ack?.({ ok: false }); return; }
        const room = String(socket.data?.sessionRoom ?? SESSION_ROOM_ID);
        const requestId = typeof data?.requestId === 'string' ? data.requestId : '';
        const senderUserId = String(socket.data?.sessionUserId ?? '');
        if (!requestId || !senderUserId) { ack?.({ ok: false }); return; }
        const result = takeoverFor(room).extend(senderUserId, requestId);
        addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), 'PLUGIN_TAKEOVER_EXTEND', result.ok, result.reason ?? '');
        ack?.(result);
      });
      socket.on('plugin-takeover-return', async (data: any, ack?: (result: unknown) => void) => {
        markSocketActivity();
        if (!canMutateSessionSocket(socket.data)) { ack?.({ ok: false }); return; }
        const room = String(socket.data?.sessionRoom ?? SESSION_ROOM_ID);
        const pluginId = takeoverTarget(data?.pluginId);
        const senderUserId = String(socket.data?.sessionUserId ?? '');
        if (!pluginId || !senderUserId) { ack?.({ ok: false }); return; }
        const result = await takeoverFor(room).returnTo(pluginId, senderUserId);
        addServerAudit(senderUserId, String(socket.data?.sessionRole ?? 'guest'), 'PLUGIN_TAKEOVER_RETURN', result.ok, `${pluginId}:${result.outcome ?? result.reason ?? ''}`);
        ack?.(result);
      });
      socket.on('plugin-takeover-history', (ack?: (result: unknown) => void) => {
        if (!canMutateSessionSocket(socket.data)) { ack?.({ entries: [] }); return; }
        const room = String(socket.data?.sessionRoom ?? SESSION_ROOM_ID);
        ack?.({ entries: takeoverFor(room).historyEntries() });
      });

      // COLLAB-P0-001: Reconnect-Resync – der Client fordert den vollständigen
      // autoritativen Zustand an, ohne die Session neu zu betreten (kein Pumping).
      socket.on('resync-session', () => {
        markSocketActivity();
        if (!socket.data?.sessionRoom) return;
        if (!canMutateSessionSocket(socket.data)) { sendOutputSnapshot(); return; }
        const snapshot = sessionRuntime.session.snapshot();
        socket.emit('plugin-delegations', { records: sessionRuntime.delegations.all() });
        socket.emit('plugin-locks-sync', { roomId: SESSION_ROOM_ID, locks: sessionRuntime.legacyLockMap() });
        socket.emit('session-state', {
          roomId: SESSION_ROOM_ID,
          revision: snapshot.revision,
          modules: snapshot.modules,
          locks: snapshot.locks,
          sequences: snapshot.sequences,
          serverTime: snapshot.serverTime,
          pluginSettings: snapshot.pluginSettings,
        });
        djHandoff.sendTo(socket);
      });

      // DCT-102: Socket.io-Relay für Modul-/AUTO_AI-State, wenn WebRTC-DataChannels
      // (noch) nicht offen sind – deterministischer Fallback über den Signaling-Pfad.
      socket.on('plugin-state', async (data: any) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const parsed = PluginStateSocketSchema.safeParse(data ?? {});
        if (!parsed.success) return;
        const senderUserId = String(socket.data?.sessionUserId ?? socket.id);
        const senderRole = String(socket.data?.sessionRole ?? 'guest');
        const { pluginId, state } = parsed.data;
        // COLLAB-P0-004 (Betreiberregel 2026-09-17): mixerMONK ist die einzige
        // Main-Einspeisung und laesst sich NIE schliessen - auch nicht vom Halter.
        // OFF wuerde die Signalkette trennen und Main UND Clock stoppen.
        if (pluginId === MIXER_NEVER_CLOSES && state === 'OFF') {
          addServerAudit(senderUserId, senderRole, 'PLUGIN_STATE', false, pluginId);
          socket.emit('rbac-denied', {
            action: 'plugin-state',
            pluginId,
            state,
            role: senderRole,
            reason: 'mixerMONK laesst sich nicht schliessen',
          });
          return;
        }
        // K-2: Lock serverseitig durchsetzen – nur der Halter darf den State ändern.
        // P1-007: mit geteiltem Store den Halter FRISCH lesen - der lokale
        // Spiegel kann bis zu einen Sweep alt sein, und dann duerfte ein
        // entthronter Halter hier noch schreiben.
        // Halter im Moment des Eintreffens: ein direkt folgendes `plugin-unlock` darf das eigene „Aus“ nicht überholen.
        const heldOnArrival = sessionRuntime.session.lockOwner(pluginId) === senderUserId;
        const delegation = sessionRuntime.delegations.get(pluginId);
        const delegated = sessionRuntime.delegations.valid({ pluginId, generationId: data?.delegationGeneration }, senderUserId, pluginId);
        if (((delegation || data?.delegationGeneration) && !delegated) || (state === 'AUTO_AI' && pluginId !== 'mixer' && !delegated)) {
          socket.emit('rbac-denied', { action: 'plugin-state', pluginId, reason: 'valid delegation required' }); return;
        }
        const lockOwner = await sessionRuntime.resolveLockOwner(pluginId);
        // L-1: heldOnArrival NACH dem await erneut gegen den AKTUELLEN Lock-Status prüfen.
        // Zwischen heldOnArrival (lokaler Spiegel) und resolveLockOwner (geteilter Store)
        // kann der Halter gewechselt haben. Wir validieren jetzt gegen den frischen Stand.
        const stillHeld = lockOwner === senderUserId;
        // Resolving a shared lock yields: do not dispatch using a pre-await grant.
        if (delegated && !sessionRuntime.delegations.valid({ pluginId, generationId: data?.delegationGeneration }, senderUserId, pluginId)) return;
        if (lockOwner && lockOwner !== senderUserId) {
          addServerAudit(senderUserId, senderRole, 'PLUGIN_STATE', false, pluginId);
          socket.emit('rbac-denied', { action: 'plugin-state', pluginId, state, role: senderRole, reason: 'locked by other' });
          return;
        }
        // Betreiber 2026-12-29: schalten, starten und stoppen darf nur der Halter (oder seine gültige KI-Delegation).
        // heldOnArrival ist der Snapshot vor dem await. Nach resolveLockOwner
        // gilt der frische Halter. Ausnahme: eigenes "Aus", wenn der Lock zwischen
        // Ankunft und Auflösung freigegeben wurde (Unlock darf OFF nicht überholen).
        const stillHeld = lockOwner === senderUserId;
        const closingAfterOwnRelease = heldOnArrival && !lockOwner && state === 'OFF';
        if (!stillHeld && !closingAfterOwnRelease && !delegated && pluginId !== MIXER_NEVER_CLOSES) {
        // P0-1: Main-Out-Schutz – mixer/master-Zustand ändert nur der MixerMONK
        // (Main-Out-Owner). Andere User dürfen den Main-Out nicht schalten,
        // auch nicht auf OFF (OFF würde das Main-Signal abwürgen).
        // R16 §P4: only mixerMONK is Main-Out protected; masterMONK follows its own lock.
        if (pluginId === 'mixer' && !canControlMainOut(senderUserId, resolveSessionMainOutUserId())) {
          addServerAudit(senderUserId, senderRole, 'PLUGIN_STATE', false, `${pluginId}:main-out protected`);
          socket.emit('rbac-denied', {
            action: 'plugin-state',
            pluginId,
            state,
            reason: 'main-out protected (mixerMONK only)',
            mainOutUserId: resolveSessionMainOutUserId(),
          });
          return;
        }
        // COLLAB-P0-001: doppelte/verspätete Events deterministisch verwerfen.
        const eventId = parsed.data.eventId
          ?? `${senderUserId}:${pluginId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
        const applied = sessionRuntime.session.applyEvent({
          id: eventId,
          type: 'plugin-state',
          senderUserId,
          pluginId,
          state,
          sequence: parsed.data.sequence,
          // Optimistische Nebenlaeufigkeit (wie im Capture-Pattern-Pfad): der
          // Absender kann die zuletzt gesehene Server-Revision mitschicken. Ist
          // sie veraltet, lehnt die Session ab und die kanonische Revision geht
          // im `plugin-state-rejected` zurueck (Resync) - kein stilles
          // Ueberschreiben eines fremden Stands.
          baseRevision: parsed.data.baseRevision,
        });
        if (!applied.accepted) {
          addServerAudit(senderUserId, senderRole, 'PLUGIN_STATE', false, `${pluginId}:${applied.reason}`);
          socket.emit('plugin-state-rejected', {
            pluginId,
            eventId,
            reason: applied.reason ?? 'invalid',
            revision: applied.revision,
          });
          return;
        }
        sessionRuntime.persist();
        addServerAudit(senderUserId, senderRole, 'PLUGIN_STATE', true, pluginId);
        // Session-Identität + Revision/Event-ID: Empfänger können ordnen/deduplizieren.
        // COLLAB-P0-002: Payload über den getesteten Vertrags-Builder bauen. Der
        // frühere Spread `{ ...parsed.data }` enthielt KEIN type, senderId und
        // timestamp (Zod strippt unbekannte Keys) - die Clients haben das Relay
        // deshalb in dispatchDataMessage verworfen, und die State-Spiegelung hing
        // allein an offenen DataChannels.
        const payload = buildPluginStateRelayPayload({
          pluginId,
          state,
          senderUserId,
          senderRole,
          revision: applied.revision,
          eventId,
          sequence: parsed.data.sequence,
          timestamp: parsed.data.timestamp,
        });
        socket.to(editorsRoom(roomId)).emit('plugin-state', payload);
        socket.emit('plugin-state-ack', { pluginId, eventId, revision: applied.revision });
        if (state !== 'AUTO_AI') sessionRuntime.delegations.revoke(pluginId, 'mode-left');
        if (state !== 'OFF') notifyPluginActivity(roomId, pluginId);
      });

      // IDEA-2026-10-07-A-F1: Capture für mehrere Nutzer, auf derselben
      // Session-Verbindung. `inputs` (Pads/Steps/Noten eines Plugin-Halters mit
      // Serverzeit) gehen NUR an den Capture-Halter (Main-Out-Owner); Drum-
      // Eingaben nur vom drumsampler-Halter, Noten nur von Plugin-Haltern.
      // `suggestion` (nur vom Capture-Halter) und `view` (Taktwahl/Verwerfen vom
      // Capture- oder Sequencer-Halter, „übernommen“ NUR vom Sequencer-Halter)
      // gehen an alle. Regeln: src/core/capture/captureRelay.ts.
      // NEW for IDEA-2026-10-07-A-F2: log-request/log-response for capturing
      // input logs from previous mixer holders during handover.
      socket.on(CAPTURE_RELAY_EVENT, (data: unknown) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!roomId) return;
        if (isListenerMode(normalizeSessionMode(socket.data?.sessionMode))) return;
        const senderUserId = String(socket.data?.sessionUserId ?? '');
        const route = routeCaptureRelay(data, {
          senderUserId,
          mainOutUserId: resolveSessionMainOutUserId(),
          lockOwner: (pluginId) => sessionRuntime.session.lockOwner(pluginId),
          senderHoldsAnyLock: sessionRuntime.session.userHoldsAnyLock(senderUserId),
          stored: lastCaptureSuggestion,
          storedEvents: lastCaptureEvents, // Übergabe: nachreichbare Eingaben
          storedLagMs: lastCaptureLagMs,
          storedPattern: lastCapturePattern, // IDEA-2026-10-07-A-F2: Engine-Pattern
        });
        const room = `session:${roomId}`;
        if (route.deliver === 'main-out') {
          // Übergabe-Vorrat (IDEA-2026-10-07-A-F2): die soeben weitergeleiteten
          // Eingaben bleiben liegen, damit ein NEUER Capture-Halter sie nach der
          // Übergabe noch abholen kann (begrenztes Fenster, Serverzeit).
          if (route.payload.kind === 'inputs') {
            lastCaptureEvents = mergeCapturedInputs(lastCaptureEvents, route.payload.events);
            lastCaptureLagMs = route.payload.lagMs;
          }
          for (const sid of io.sockets.adapter.rooms.get(room) ?? []) {
            const target = io.sockets.sockets.get(sid);
            if (!target || sid === socket.id) continue;
            if (String(target.data?.sessionUserId ?? '') !== route.target) continue;
            if (isListenerMode(normalizeSessionMode(target.data?.sessionMode))) continue;
            target.emit(CAPTURE_RELAY_EVENT, route.payload);
          }
          return;
        }
        if (route.deliver === 'room') {
          lastCaptureSuggestion = route.stored;
          socket.to(editorsRoom(roomId)).emit(CAPTURE_RELAY_EVENT, route.payload);
          return;
        }
        // IDEA-2026-10-07-A-F2: neuer Engine-Pattern-Stand - Server-Version
        // speichern und an ALLE spiegeln (auch den Absender: sein Echo setzt
        // die Version, auf der seine nächste Sendung aufbaut).
        if (route.deliver === 'room-pattern') {
          lastCapturePattern = route.storedPattern;
          io.to(editorsRoom(roomId)).emit(CAPTURE_RELAY_EVENT, route.payload);
          return;
        }
        // Abgelehnte Taktwahl/Übernahme: Absender auf den Server-Stand zurücksetzen.
        if (lastCaptureSuggestion && route.reason !== 'invalid' && (data as { kind?: unknown } | null)?.kind === 'view') {
          socket.emit(CAPTURE_RELAY_EVENT, { kind: 'suggestion', suggestion: lastCaptureSuggestion });
        }
      });

      // Studio-Speicher (Betreiber 2026-10-06: nichts auf den Geräten): Einträge,
      // die früher im Browser lagen, liegen in der Session; Änderungen gehen an alle.
      socket.on('store-set', (data: unknown) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const key = String((data as { key?: unknown })?.key ?? '');
        const value = (data as { value?: unknown })?.value;
        if (MIXER_HOLDER_KEYS.has(key) && !mayControlFleet(socket.data)) {
          socket.emit('store-rejected', { key, reason: 'mixer-holder-only' });
          return;
        }
        const result = sessionRuntime.session.storeSet(key, typeof value === 'string' ? value : '', String(socket.data?.sessionUserId ?? ''));
        if ('reason' in result) {
          socket.emit('store-rejected', { key, reason: result.reason });
          return;
        }
        sessionRuntime.persist();
        socket.to(editorsRoom(roomId)).emit('store-update', { key, value });
        if (key === VISUALS_SWITCH_KEY) onVisualsSwitch();
      });
      socket.on('store-remove', (data: unknown) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const key = String((data as { key?: unknown })?.key ?? '');
        if (MIXER_HOLDER_KEYS.has(key) && !mayControlFleet(socket.data)) return;
        if (!sessionRuntime.session.storeRemove(key)) return;
        sessionRuntime.persist();
        socket.to(editorsRoom(roomId)).emit('store-update', { key, value: null });
        if (key === VISUALS_SWITCH_KEY) onVisualsSwitch();
      });

      // Beständige Plugins (Betreiber 2026-10-06): der Halter speichert den Stand
      // seines Plugins; der Server prüft Halter + Größe, sichert ihn mit der
      // Session und verteilt ihn, damit der nächste Halter genau damit startet.
      socket.on('plugin-settings', (data: unknown) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const userId = String(socket.data?.sessionUserId ?? '');
        const pluginId = String((data as { pluginId?: unknown })?.pluginId ?? '').trim().slice(0, 64);
        const currentDelegation = sessionRuntime.delegations.get(pluginId);
        if ((currentDelegation || (data as any)?.delegationGeneration) && !sessionRuntime.delegations.valid({ pluginId, generationId: (data as any)?.delegationGeneration }, String(socket.data.sessionUserId ?? ''), pluginId)) {
          socket.emit('plugin-settings-rejected', { pluginId, reason: 'valid delegation required' }); return;
        }
        const before = sessionRuntime.session.getPluginSettings(pluginId)?.settings ?? null;
        const now = Date.now();
        // SP-P2-03: Basisrevision + Akteur (Nutzer|Generation) für die Konfliktregel.
        const rawBase = (data as { baseRevision?: unknown })?.baseRevision;
        const generation = (data as any)?.delegationGeneration;
        const result = sessionRuntime.session.setPluginSettings(pluginId, userId, (data as { settings?: unknown })?.settings, now,
          () => sessionRuntime.delegations.valid({ pluginId, generationId: generation }, userId, pluginId),
          { baseRevision: typeof rawBase === 'number' ? rawBase : undefined, actor: `${userId}|${typeof generation === 'string' ? generation : ''}` });
        if ('reason' in result) {
          socket.emit('plugin-settings-rejected', { pluginId, reason: result.reason });
          return;
        }
        sessionRuntime.persist();
        socket.to(editorsRoom(roomId)).emit('plugin-settings', { pluginId, ...result.entry });
        // Eigener Schreibvorgang: Serverstand (Revision, ggf. Raumrevision) zurück an den Sender.
        socket.emit('plugin-settings-ack', { pluginId, ...result.entry });
        // Paket H: angenommener Stand wird ein (zusammengefasster) Undo-Schritt.
        const undoBefore = sessionRuntime.undoHistory.summary(pluginId);
        sessionRuntime.undoHistory.record(pluginId, before, result.entry.settings, userId, now,
          (data as any)?.delegationGeneration ? 'ai-delegation' : 'user');
        const undoAfter = sessionRuntime.undoHistory.summary(pluginId);
        if (JSON.stringify(undoBefore) !== JSON.stringify(undoAfter)) io.to(editorsRoom(roomId)).emit('plugin-undo-state', undoAfter);
        // J4: Reglerbewegungen des Halters in den Capture-Ring (Transportzeit).
        // `automatedValues` (Wiedergabe-Werte) schließt nur vom Erfassen aus –
        // keine Berechtigungswirkung; Halter/Delegation ist oben geprüft.
        captureHolderWrite(sessionRuntime.captureAutomation, {
          automated: sanitizeAutomatedValues((data as { automatedValues?: unknown } | null)?.automatedValues),
          pluginId, userId, lockOwner: sessionRuntime.session.lockOwner(pluginId, now),
          delegated: Boolean((data as any)?.delegationGeneration), before, after: result.entry.settings, serverMs: now,
          clock: parseSharedClock((sessionRuntime.session.getPluginSettings('mixer')?.settings as Record<string, unknown> | undefined)?.[SHARED_CLOCK_SECTION]),
          // TODO 2.6 I4: musikalische Zeit über die Tempo-Map des mixerMONK-Stands.
          meter: (() => {
            const desk = (sessionRuntime.session.getPluginSettings('mixer')?.settings as { desk?: { timeSig?: unknown; tempoMap?: unknown } } | undefined)?.desk;
            return { tempoMap: sanitizeTempoMap(desk?.tempoMap), timeSignature: desk?.timeSig };
          })(),
        });
      });

      // J4 „Automation übernehmen“: nur der Halter; die Lane geht an alle
      // Geräte der Session (bestehendes Automationsmodell `AutomationTimeline`).
      socket.on('capture-automation-commit', (data: unknown) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const userId = String(socket.data?.sessionUserId ?? '');
        const d = (data ?? {}) as Record<string, unknown>;
        const pluginId = String(d.pluginId ?? '').trim().slice(0, 64);
        const now = Date.now();
        const outcome = commitCapturedAutomation(sessionRuntime.captureAutomation, {
          userId, lockOwner: sessionRuntime.session.lockOwner(pluginId, now), nowMs: now,
          request: { pluginId, path: String(d.path ?? '').slice(0, 200), fromStep: Number(d.fromStep), toStep: Number(d.toStep), bpm: Number(d.bpm),
            timeSignature: ((sessionRuntime.session.getPluginSettings('mixer')?.settings as { desk?: { timeSig?: unknown } } | undefined)?.desk?.timeSig),
            tempoMap: sanitizeTempoMap((sessionRuntime.session.getPluginSettings('mixer')?.settings as { desk?: { tempoMap?: unknown } } | undefined)?.desk?.tempoMap),
            min: d.min === undefined ? undefined : Number(d.min), max: d.max === undefined ? undefined : Number(d.max) },
        });
        if (!outcome.ok) { socket.emit('capture-automation-rejected', { pluginId, reason: outcome.reason }); return; }
        io.to(editorsRoom(roomId)).emit('capture-automation-lane', { pluginId, userId, ...outcome.result });
      });

      // Paket H: Undo/Redo je Plugin. Nur Halter oder gültige Delegation (gleiche
      // Prüfung wie beim Settings-Schreiben); Ergebnis geht als normales
      // Settings-Update an alle Geräte der Session.
      const handleUndoRedo = (direction: 'undo' | 'redo', data: unknown): void => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const userId = String(socket.data?.sessionUserId ?? '');
        const pluginId = String((data as { pluginId?: unknown })?.pluginId ?? '').trim().slice(0, 64);
        const generationId = (data as any)?.delegationGeneration;
        const reject = (reason: string): void => { socket.emit('plugin-undo-rejected', { pluginId, direction, reason }); };
        if (!pluginId) { reject('invalid'); return; }
        const currentDelegation = sessionRuntime.delegations.get(pluginId);
        if ((currentDelegation || generationId) && !sessionRuntime.delegations.valid({ pluginId, generationId }, userId, pluginId)) {
          reject('valid delegation required'); return;
        }
        const step = direction === 'undo' ? sessionRuntime.undoHistory.peekUndo(pluginId) : sessionRuntime.undoHistory.peekRedo(pluginId);
        const now = Date.now();
        if (sessionRuntime.session.lockOwner(pluginId, now) !== userId && !(generationId && sessionRuntime.delegations.valid({ pluginId, generationId }, userId, pluginId))) {
          reject('not-owner'); return;
        }
        if (!step) { reject('empty'); return; }
        const result = sessionRuntime.session.setPluginSettings(pluginId, userId, direction === 'undo' ? step.before : step.after, now,
          () => sessionRuntime.delegations.valid({ pluginId, generationId }, userId, pluginId),
          // Undo/Redo ist ein eigener Akteur: ältere, danach eintreffende Stände werden abgewiesen.
          { actor: `undo|${direction}|${now}|${userId}` });
        if ('reason' in result) { reject(result.reason); return; }
        if (direction === 'undo') sessionRuntime.undoHistory.commitUndo(pluginId);
        else sessionRuntime.undoHistory.commitRedo(pluginId);
        sessionRuntime.persist();
        io.to(editorsRoom(roomId)).emit('plugin-settings', { pluginId, ...result.entry });
        io.to(editorsRoom(roomId)).emit('plugin-undo-state', sessionRuntime.undoHistory.summary(pluginId));
      };
      // H4: Zieh-Geste = genau ein Undo-Schritt. Nur Halter oder gültige
      // Delegation; sonst still ignoriert (Schreibrechte prüft plugin-settings).
      socket.on('plugin-undo-gesture', (data: unknown) => {
        markSocketActivity();
        if (!canMutateSessionSocket(socket.data)) return;
        const userId = String(socket.data?.sessionUserId ?? '');
        const pluginId = String((data as { pluginId?: unknown })?.pluginId ?? '').trim().slice(0, 64);
        const phase = (data as { phase?: unknown })?.phase;
        if (!pluginId || (phase !== 'begin' && phase !== 'end')) return;
        const now = Date.now();
        const generationId = (data as any)?.delegationGeneration;
        const allowed = sessionRuntime.session.lockOwner(pluginId, now) === userId
          || Boolean(generationId && sessionRuntime.delegations.valid({ pluginId, generationId }, userId, pluginId));
        if (!allowed) return;
        if (phase === 'begin') sessionRuntime.undoHistory.beginGesture(pluginId, userId, now);
        else sessionRuntime.undoHistory.endGesture(pluginId, userId);
      });
      socket.on('plugin-undo', (data: unknown) => handleUndoRedo('undo', data));
      socket.on('plugin-redo', (data: unknown) => handleUndoRedo('redo', data));

      // Session-Ausgänge: Meldung bereinigen (Art = Modus des Sockets) und an
      // alle Geräte der Session verteilen.
      socket.on('endpoint-report', (data: unknown) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!roomId) return;
        const report = sanitizeEndpointReport(normalizeEndpointMode(normalizeSessionMode(socket.data?.sessionMode)), data);
        if (!report) return;
        endpointReports.set(socket.id, report);
        broadcastEndpoints(`session:${roomId}`);
      });

      // COLLAB-P1-004: Aktives Plugin/Nav an die Session spiegeln. Reiner
      // UI-Hinweis (kein Audio-State, keine Lock-Wirkung) – egal welcher User
      // gerade welches Modul bedient, die anderen sehen es im Header.
      socket.on('session-nav', (data: any) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const senderUserId = String(socket.data?.sessionUserId ?? socket.id);
        const senderRole = String(socket.data?.sessionRole ?? 'guest');
        const pluginId = String(data?.pluginId ?? '').trim().slice(0, 64);
        if (!pluginId) return;
        const payload = { pluginId, senderUserId, senderRole, ts: Date.now() };
        socket.to(editorsRoom(roomId)).emit('session-nav', payload);
      });

      // TODO K1: Worklet-Watchdog hat lokal eine Quelle in den Bypass gesetzt.
      // Reine Meldung an ALLE Session-Nutzer (inkl. Absender); kein Zustand.
      socket.on('worklet-watchdog', (data: any) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!roomId || !canMutateSessionSocket(socket.data)) return;
        const channel = String(data?.channel ?? '');
        const reason = data?.reason === 'clip' ? 'clip' : data?.reason === 'nan' ? 'nan' : '';
        if (!isWatchdogChannel(channel) || !reason) return;
        const senderUserId = String(socket.data?.sessionUserId ?? socket.id);
        io.to(editorsRoom(roomId)).emit('worklet-watchdog', { channel, reason, senderUserId, ts: Date.now() });
      });

      // TODO K1: Watchdog-Reset durch den Halter (oder gültige Delegation) des
      // zugeordneten Plugins; Meldung an alle, damit die Anzeige verschwindet.
      socket.on('worklet-watchdog-reset', (data: any) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!roomId || !canMutateSessionSocket(socket.data)) return;
        const channel = String(data?.channel ?? '');
        const userId = String(socket.data?.sessionUserId ?? '');
        const generationId = typeof data?.delegationGeneration === 'string' ? data.delegationGeneration : undefined;
        const now = Date.now();
        if (!isWatchdogChannel(channel) || !canResetWatchdog(channel, userId, {
          lockOwner: (pluginId) => sessionRuntime.session.lockOwner(pluginId, now),
          delegationValid: (pluginId) => !!generationId && sessionRuntime.delegations.valid({ pluginId, generationId }, userId, pluginId),
        })) {
          socket.emit('rbac-denied', { action: 'worklet-watchdog-reset', channel, reason: 'not-owner' }); return;
        }
        io.to(editorsRoom(roomId)).emit('worklet-watchdog-reset', { channel, pluginId: watchdogPluginOf(channel), senderUserId: userId, ts: now });
      });

      // P0-1: Server-validierter Main-Out-Parameterkanal (MixerMONK exklusiv).
      // Clients, die Main-Out-Parameter (masterVolume, Fades, …) ändern wollen,
      // senden hierhin statt über den unkontrollierten Peer-Pfad. Der Server
      // validiert Berechtigung + Payload und broadcastet an den Session-Raum.
      socket.on('main-out-update', (data: unknown) => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!canMutateSessionSocket(socket.data)) return;
        const senderUserId = String(socket.data?.sessionUserId ?? socket.id);
        const senderRole = String(socket.data?.sessionRole ?? 'guest');
        const mainOutUserId = resolveSessionMainOutUserId();
        if (!canControlMainOut(senderUserId, mainOutUserId)) {
          addServerAudit(senderUserId, senderRole, 'MAIN_OUT_UPDATE', false);
          socket.emit('rbac-denied', {
            action: 'main-out-update',
            role: senderRole,
            reason: 'main-out protected (MixerMONK only)',
            mainOutUserId,
          });
          return;
        }
        // COLLAB-P1-005: zusaetzlich Allow-List + Wertebereich. Vorher wurde ein
        // formal gueltiger Payload mit unbekanntem Namen (z. B. `bpm`) oder
        // einem Wert ausserhalb des Bereichs (`masterVolumeDb = 99`) ungeprueft
        // an alle Peers gespiegelt und dort auf den Main-Out angewandt.
        // `'reason' in parsed` statt `!parsed.ok`: das Repo faehrt ohne `strict`
        // (strictNullChecks off), dort greift die Diskriminanten-Verengung ueber
        // ein Boolean-Literal nicht - die `in`-Verengung schon.
        const parsed = validateMainOutPayload(data);
        if ('reason' in parsed) {
          addServerAudit(senderUserId, senderRole, 'MAIN_OUT_UPDATE', false, String(parsed.reason));
          socket.emit('main-out-update-rejected', {
            param: String((data as { param?: unknown } | null)?.param ?? ''),
            reason: parsed.reason,
          });
          return;
        }
        addServerAudit(senderUserId, senderRole, 'MAIN_OUT_UPDATE', true, `${parsed.param}=${parsed.value}`);
        const payload = {
          param: parsed.param,
          value: parsed.value,
          senderUserId,
          senderRole,
          ts: Date.now(),
        };
        socket.to(editorsRoom(roomId)).emit('main-out-update', payload);
        socket.emit('main-out-update', payload);
      });

      socket.on('leave-session', async () => {
        markSocketActivity();
        const roomId = socket.data?.sessionRoom;
        if (!roomId) return;
        const userId = String(socket.data?.sessionUserId ?? '');
        // K-5/COLLAB-P0-001: Locks des Users beim Verlassen freigeben.
        // A passive output using the same client-supplied ID must never
        // release an editor's locks. An editor with another live socket of
        // the same identity also keeps those locks until its last socket leaves.
        const anotherEditor = sessionMembers(`session:${roomId}`, socket.id)
          .some((member) => member.userId === userId);
        const isEditor = !isListenerMode(normalizeSessionMode(socket.data?.sessionMode));
        // ZUERST die Identitaet loeschen - das ist die Rechtsschranke. Sie darf
        // nicht hinter einem `await` liegen (P1-007): sonst koennte ein direkt
        // danach gesendetes `store-remove`/`plugin-lock` noch als Mitglied
        // durchgehen (Test DAW-Breaker, fruehere synchrone Reihenfolge).
        socket.leave(`session:${roomId}`);
        socket.leave(editorsRoom(roomId));
        clearSessionSocketIdentity(socket.data);
        // P1-007: mit geteiltem Store werden die Locks dort freigegeben -
        // sonst blieben sie fuer die andere Instanz bestehen.
        // Vorher wie bei der Trennung: offene Übernahme-Fragen enden, Übernommenes
        // geht an den ursprünglichen Halter – sonst bekäme ein Gegangener Plugins.
        if (isEditor && !anotherEditor) {
          try { await takeoverFor(roomId).handleDisconnect(userId); } catch { /* session may be gone */ }
        }
        const released = isEditor && !anotherEditor
          ? await sessionRuntime.releaseUserLocks(userId)
          : [];
        for (const pluginId of released) {
          socket.to(editorsRoom(roomId)).emit('plugin-unlock', { pluginId, userId, reason: 'left' });
        }
        sessionRuntime.persist();
        if (released.includes('mixer')) broadcastMainOutOwner(`session:${roomId}`);
        socket.to(`session:${roomId}`).emit('peer-left', { roomId, socketId: socket.id, userId });
        broadcastSessionMembers(`session:${roomId}`);
        notifyPresence(sessionMembers(`session:${roomId}`, socket.id).length);
        endpointReports.delete(socket.id);
        broadcastEndpoints(`session:${roomId}`);
        if (released.includes('mixer')) {
          void ensureMixerHolder(`session:${roomId}`, socket.id).catch((e) => warn('[signaling] mixerMONK-Halter nicht vergeben:', (e as Error).message));
        }
      });

      // Seite geschlossen oder neu geladen: ein Neuladen ist in Sekunden zurück, ein Schließen kommt nicht wieder.
      socket.on('leaving', () => { socket.data.leaving = true; });
      socket.on('disconnect', async (reason: string) => {
        const roomId = socket.data?.sessionRoom;
        if (!roomId) return;
        endpointReports.delete(socket.id);
        broadcastEndpoints(`session:${roomId}`);
        const userId = String(socket.data?.sessionUserId ?? '');
        // R17: a disconnect ends DJ claims – pending asks are void and taken plugins
        // go back to their original holder (or become free).
        // Abgerissene Verbindung (WLAN-Aussetzer, App-Wechsel am iPhone): kurz warten, sonst verliert der DJ den
        // Mixer mitten im Set. Wer selbst geht (Abmelden, Tab bewusst getrennt), gibt sofort frei.
        const lost = !/namespace disconnect/.test(String(reason)) && !isListenerMode(normalizeSessionMode(socket.data?.sessionMode))
          && reconnectGraceMs > 0 && (sessionRuntime.session.userHoldsAnyLock(userId) || sessionRuntime.delegations.heldBy(userId));
        if (lost) {
          socket.to(`session:${roomId}`).emit('peer-left', { roomId, socketId: socket.id, userId });
          broadcastSessionMembers(`session:${roomId}`);
          notifyPresence(sessionMembers(`session:${roomId}`, socket.id).length);
          clearTimeout(reconnecting.get(userId));
          reconnecting.set(userId, setTimeout(() => {
            reconnecting.delete(userId);
            if (sessionMembers(`session:${roomId}`, '').some((m) => m.userId === userId)) return;
            void endEditor(roomId, userId).catch((e) => warn('[signaling] Locks nach Trennung nicht freigegeben:', (e as Error).message));
          }, socket.data?.leaving ? Math.min(8000, reconnectGraceMs) : reconnectGraceMs));
          reconnecting.get(userId)?.unref?.();
          return;
        }
        // K-5: Locks des getrennten Users sofort freigeben und verteilen.
        // A passive output using the same client-supplied ID must never
        // release an editor's locks. An editor with another live socket of
        // the same identity also keeps those locks until its last socket leaves.
        const anotherEditor = sessionMembers(`session:${roomId}`, socket.id)
          .some((member) => member.userId === userId);
        const isEditor = !isListenerMode(normalizeSessionMode(socket.data?.sessionMode));
        if (isEditor && !anotherEditor) {
          try { await takeoverFor(roomId).handleDisconnect(userId); } catch { /* session may be gone */ }
        }
        const released = isEditor && !anotherEditor
          ? await sessionRuntime.releaseUserLocks(userId)
          : [];
        for (const pluginId of released) {
          socket.to(editorsRoom(roomId)).emit('plugin-unlock', { pluginId, userId, reason: 'disconnect' });
        }
        sessionRuntime.persist();
        if (released.includes('mixer')) broadcastMainOutOwner(`session:${roomId}`);
        socket.to(`session:${roomId}`).emit('peer-left', { roomId, socketId: socket.id, userId: socket.data?.sessionUserId });
        if (released.includes('mixer')) {
          void ensureMixerHolder(`session:${roomId}`, socket.id).catch((e) => warn('[signaling] mixerMONK-Halter nicht vergeben:', (e as Error).message));
        }
        notifyPresence(sessionMembers(`session:${roomId}`, socket.id).length);
      });
    });

    // ---------------------------------------------------------------------
    // SFU (Mediasoup) – skalierbarer Kollaborations-Transport für 10+ Nutzer
    // Aktiviert mit ENABLE_SFU=1. Baut einen Mediasoup-Router pro Session auf
    // und bedient die RTC-Capabilities-/Transport-/Produce-/Consume-Anfragen
    // des Frontend-`MediasoupTransport`.
    // ---------------------------------------------------------------------
    if ((process.env.ENABLE_SFU || '').trim() === '1') {
      try {
        const mediasoup = (await import('mediasoup')) as any;
        // F6: Pfad der SFU-Signalisierung aus derselben Quelle wie die
        // /api/webrtc-config-Antwort - Client und Server koennen nicht auseinanderlaufen.
        const SFU_SIGNALING_PATH = normalizeSfuSignalingPath(process.env.SFU_SIGNALING_PATH);
        const sfuIo = new Server(server, {
          cors: {
            origin: CORS_ORIGIN,
            methods: ['GET', 'POST'],
          },
          path: SFU_SIGNALING_PATH,
        });

        // Globale (für diese Prozessinstanz) Worker/Router-Registry je Session.
        // RTC-Portbereich per Env einstellbar, damit der docker-compose-Portbereich
        // klein gehalten werden kann (sonst erzeugt Docker sehr viele iptables-Regeln).
        const SFU_RTC_MIN_PORT = Number(process.env.SFU_RTC_MIN_PORT || 40000);
        const SFU_RTC_MAX_PORT = Number(process.env.SFU_RTC_MAX_PORT || 40099);
        // F6: Die öffentliche IP zur LAUFZEIT ermitteln, statt sie zu erwarten.
        // Vorher war SFU_ANNOUNCED_IP auf dem SFU-Knoten leer (bzw. im Portal-Pfad
        // die PRIVATE 10.x-Adresse aus `hostname -I`) - Mediasoup kündigte dann
        // Adressen an, die kein externer Browser erreichen kann, ohne dass es
        // irgendwo stand.
        const announced = await resolveSfuAnnouncedIp(process.env);
        const SFU_ANNOUNCED_IP = announced.announcedIp ?? undefined;
        if (SFU_ANNOUNCED_IP) {
          log(`SFU: announcedIp=${SFU_ANNOUNCED_IP} (Quelle: ${announced.source})`);
        } else {
          warn(
            '[sfu] SFU_ANNOUNCED_IP nicht ermittelbar - ICE-Kandidaten tragen keine oeffentliche Adresse, '
            + `der Medienpfad bleibt auf das LAN beschraenkt (${announced.reason ?? 'unbekannt'}; `
            + `Versuche: ${announced.attempts.join(' | ') || 'keine'})`,
          );
        }
        const mWorker = await mediasoup.createWorker({ rtcMinPort: SFU_RTC_MIN_PORT, rtcMaxPort: SFU_RTC_MAX_PORT });
        mWorker.on('died', () => { sfuHealth.ready = false; });
        closeSfu = () => { sfuHealth.ready = false; mWorker.close(); void sfuIo.close(); };
        const healthRouter = await mWorker.createRouter({ mediaCodecs: [
          { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
          { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
        ] });
        healthRouter.close();
        sfuHealth.ready = !mWorker.closed;
        const routers = new Map<string, any>();
        // Producer-Registry je Session: erlaubt Peer-uebergreifendes Consume.
        const sessionProducers = new Map<string, Map<string, any>>();

        const ensureRouter = async (sessionId: string) => {
          if (!routers.has(sessionId)) {
            const router = await mWorker.createRouter({
              mediaCodecs: [
                { kind: 'audio', mimeType: 'audio/opus', clockRate: 48000, channels: 2 },
                // Visual output uses a video MediaStreamTrack; VP8 is broadly
                // supported in current Chromium/Firefox/WebKit WebRTC clients.
                { kind: 'video', mimeType: 'video/VP8', clockRate: 90000 },
              ],
            });
            routers.set(sessionId, router);
          }
          return routers.get(sessionId);
        };

        // DB-005: Authenticating at the SFU namespace's own handshake is
        // mandatory. Its external host cannot rely on the studio HttpOnly
        // cookie. A signed 90-second ticket is obtained via /api/sfu-ticket.
        sfuIo.use(async (socket: any, next: (err?: Error) => void) => {
          const origin = String(socket.handshake?.headers?.origin ?? '');
          if (
            ALLOWED_ORIGINS.length > 0 &&
            !ALLOWED_ORIGINS.includes('*') &&
            origin &&
            !ALLOWED_ORIGINS.includes(origin)
          ) return next(new Error('origin-not-allowed'));
          // Dedicated SFU nodes need only the shared ticket-signing secret;
          // they need not accept or even possess the app's master token.
          if (!studioSessionSecret.trim()) {
            return next(new Error('sfu-auth-unconfigured'));
          }
          const sessionId = socket.handshake?.query?.sessionId;
          if (!validSfuSessionId(sessionId)) {
            return next(new Error('invalid-sfu-session'));
          }
          const token = socket.handshake?.auth?.token;
          if (!(await verifySfuTicket(token, studioSessionSecret, sessionId))) {
            return next(new Error('unauthorized-sfu'));
          }
          next();
        });

        sfuIo.on('connection', (socket: any) => {
          const sessionId = (socket.handshake?.query?.sessionId || 'main').toString();
          // S-5: sessionId strikt whitelisten (kein Path/Namespace-Injection in Raumnamen).
          if (!/^[a-zA-Z0-9_-]{1,64}$/.test(sessionId)) {
            socket.disconnect(true);
            return;
          }
          // Mehrere Transports je Socket (send + recv) und lokale Producer-Map.
          const transports = new Map<string, any>();
          const producers = new Map<string, any>();
          if (!sessionProducers.has(sessionId)) sessionProducers.set(sessionId, new Map());
          const sessionProducerMap = sessionProducers.get(sessionId)!;
          socket.join(`sfu-session:${sessionId}`);

          // DB-020: ITransport.broadcast() uses Socket.IO 'data'. The SFU
          // endpoint must relay it only to members authenticated for the SAME
          // SFU session; never blindly forward to the default signaling room.
          let relayWindowStart = Date.now();
          let relayMessages = 0;
          socket.on('data', (payload: unknown) => {
            const now = Date.now();
            if (now - relayWindowStart >= 1000) {
              relayWindowStart = now;
              relayMessages = 0;
            }
            if (++relayMessages > 100) return;
            let json: string | undefined;
            try { json = JSON.stringify(payload); } catch { return; }
            if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > 64 * 1024) return;
            socket.to(`sfu-session:${sessionId}`).emit('data', payload, socket.id);
          });

          socket.on('getRouterRtpCapabilities', async (_d: any, cb: any) => {
            try {
              const router = await ensureRouter(sessionId);
              cb?.({ rtpCapabilities: router.rtpCapabilities });
            } catch (e) { console.warn('[sfu] operation failed:', (e as Error).message); cb?.({ error: 'internal' }); }
          });
          socket.on('createTransport', async (data: any, cb: any) => {
            try {
              const router = await ensureRouter(sessionId);
              const transport = await router.createWebRtcTransport({
                listenIps: [{ ip: process.env.SFU_LISTEN_IP || '0.0.0.0', announcedIp: SFU_ANNOUNCED_IP } as any],
                enableUdp: true, enableTcp: true, preferUdp: true,
              });
              transport.on('dtlsstatechange', (s: string) => { if (s === 'closed') transport.close(); });
              transports.set(transport.id, transport);
              if (data?.direction) transport.appData.direction = data.direction;
              cb?.({
                id: transport.id,
                iceParameters: transport.iceParameters,
                iceCandidates: transport.iceCandidates,
                dtlsParameters: transport.dtlsParameters,
              });
            } catch (e) { console.warn('[sfu] operation failed:', (e as Error).message); cb?.({ error: 'internal' }); }
          });
          socket.on('connectTransport', async (data: any, cb: any) => {
            try {
              const t = transports.get(String(data?.transportId ?? ''));
              if (!t) throw new Error('kein transport');
              await t.connect({ dtlsParameters: data.dtlsParameters });
              cb?.({});
            } catch (e) { console.warn('[sfu] operation failed:', (e as Error).message); cb?.({ error: 'internal' }); }
          });
          socket.on('produce', async (data: any, cb: any) => {
            try {
              const t = transports.get(String(data?.transportId ?? ''));
              if (!t) throw new Error('kein transport');
              if (t.appData?.direction === 'recv') throw new Error('recv-transport kann nicht produzieren');
              const producer = await t.produce({
                kind: data.kind, rtpParameters: data.rtpParameters, appData: data.appData,
              });
              producers.set(producer.id, producer);
              sessionProducerMap.set(producer.id, producer);
              socket.to(`sfu-session:${sessionId}`).emit('new-producer', { producerId: producer.id, kind: producer.kind });
              cb?.({ id: producer.id });
            } catch (e) { console.warn('[sfu] operation failed:', (e as Error).message); cb?.({ error: 'internal' }); }
          });
          socket.on('consume', async (data: any, cb: any) => {
            try {
              const t = transports.get(String(data?.transportId ?? ''));
              if (!t) throw new Error('kein transport');
              if (t.appData?.direction === 'send') throw new Error('send-transport kann nicht konsumieren');
              const producer = sessionProducerMap.get(String(data?.producerId ?? ''));
              if (!producer) throw new Error('producer nicht gefunden');
              // INFRA-HETZNER-015, GEMESSEN AM 2026-09-24: mediasoup erzeugt
              // Consumer PAUSIERT. Ohne `paused: false` (oder ein anschliessendes
              // `resume()`) laeuft die Signalisierung sauber durch - Socket
              // verbunden, Transports aufgebaut, Producer und Consumer erzeugt -
              // aber es fliesst NIE ein RTP-Paket. Der Echtpfadtest meldete genau
              // das: "rtp-stats bytes=0 packets=0" bei sonst vollstaendiger
              // Schrittkette. Im ganzen Modul gab es kein einziges resume().
              const consumer = await t.consume({
                producerId: producer.id, rtpCapabilities: data.rtpCapabilities,
                paused: false,
              });
              // Doppelt gehalten: falls eine mediasoup-Version `paused` ignoriert,
              // ist der explizite Aufruf der zweite Weg zum selben Ziel.
              try { await consumer.resume(); } catch { /* schon aktiv */ }
              cb?.({
                id: consumer.id, kind: consumer.kind,
                rtpParameters: consumer.rtpParameters, producerId: producer.id,
              });
            } catch (e) { console.warn('[sfu] operation failed:', (e as Error).message); cb?.({ error: 'internal' }); }
          });
          socket.on('disconnect', () => {
            for (const t of transports.values()) {
              try { t.close(); } catch { /* ignore */ }
            }
            transports.clear();
            for (const [id] of producers) {
              sessionProducerMap.delete(id);
            }
            producers.clear();
          });
        });
        log(`SFU (Mediasoup) aktiviert: ${SFU_SIGNALING_PATH}`);
      } catch (e) {
        warn('Mediasoup SFU nicht gestartet (ENABLE_SFU):', (e as Error).message);
      }
    }
  } catch (e) {
    if (e instanceof SharedLockStoreRequiredError) throw e;
    warn('Socket.io signaling disabled:', (e as Error).message);
  }

  // BEFUND 2026-10-06: Der Socket-Scope oben endet mit dem try/catch; die
  // Mitgliederliste und `ensureMixerHolder` gelten nur darin. Fuer den Aufruf
  // von aussen (Session-Reset) wird der Halter hier neu vergeben - mit der
  // EIGENEN Raum-Konstante, damit es auch greift, wenn der Socket-Aufbau
  // fehlschlug (dann gibt es ohnehin keine Mitglieder und nichts zu tun).
  let ensureMixerHolderOutside = (): string | null => null;
  {
    const room = 'session:studio-session'; // == SESSION_ROOM_ID im Socket-Scope oben
    const members = (): string[] => {
      const out: string[] = [];
      const sockets = io.sockets?.adapter?.rooms?.get(room);
      if (!sockets) return out;
      for (const sid of sockets) {
        const s = io.sockets.sockets.get(sid);
        if (s?.data?.sessionUserId && !isListenerMode(normalizeSessionMode(s?.data?.sessionMode))) {
          out.push(String(s.data.sessionUserId));
        }
      }
      return out;
    };
    ensureMixerHolderOutside = (): string | null => {
      const ids = members();
      if (!ids.length) return null;
      const announce = (assigned: string): void => {
        sessionRuntime.persist();
        io.to(editorsRoom('studio-session')).emit('plugin-lock', {
          pluginId: 'mixer',
          lockedBy: assigned,
          timestamp: Date.now(),
          ttl: pluginLockTtlMs,
          revision: sessionRuntime.session.revision,
          reason: 'auto-holder-after-reset',
        });
      };
      if (sessionRuntime.lockBackend() === 'memory') {
        // Single-Instance: unveraendert synchron - der Aufrufer bekommt den Halter.
        const assigned = sessionRuntime.session.ensureHolder('mixer', ids);
        if (!assigned) return null;
        announce(assigned);
        return assigned;
      }
      // P1-007: mit geteiltem Store entscheidet Redis, und das ist asynchron.
      // Der Raum bekommt das Ergebnis als Broadcast; der Rueckgabewert dieser
      // synchronen Schnittstelle kann den Halter noch nicht enthalten.
      void sessionRuntime.ensureLockHolder('mixer', ids)
        .then((assigned) => { if (assigned) announce(assigned); })
        .catch((e) => warn('[signaling] mixerMONK-Halter nach Reset nicht vergeben:', (e as Error).message));
      return sessionRuntime.session.lockOwner('mixer');
    };
  }

  /**
   * P1-007/P1-008: Redis-Verbindungen (Raum-Adapter und Lock-Store) freigeben.
   * Idempotent und best effort - ein Shutdown darf daran nicht scheitern.
   * Sockets und HTTP bleiben unberuehrt.
   */
  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    clearInterval(delegationSweep);
    sessionRuntime.delegations.onChange = () => {};
    if (closePromise) return closePromise;
    closeSfu();
    const adapter = socketAdapterHandle;
    const locks = lockStoreHandle;
    socketAdapterHandle = null;
    lockStoreHandle = null;
    if (!adapter && !locks) {
      closePromise = Promise.resolve();
      return closePromise;
    }
    closePromise = (async () => {
      if (adapter) {
        await adapter.close().catch((e) => warn('[signaling] Adapter schliessen:', (e as Error).message));
      }
      if (locks) {
        await locks.close().catch((e) => warn('[locks] Store schliessen:', (e as Error).message));
      }
      log('[signaling] Redis-Verbindungen (Adapter/Lock-Store) geschlossen.');
    })();
    return closePromise;
  };
  // Ohne Aenderung an server.ts: beim geordneten Herunterfahren (docker stop ->
  // SIGTERM) gibt der Hub seine Verbindungen selbst frei. In Tests keine Hooks.
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    process.once('SIGTERM', () => { void close(); });
    process.once('SIGINT', () => { void close(); });
  }

  const broadcastDelegations = () => {
    const room = editorsRoom('studio-session');
    io.to(room).emit('plugin-delegations', { records: sessionRuntime.delegations.all() });
    io.to(room).emit('plugin-locks-sync', { locks: sessionRuntime.legacyLockMap() });
    const snapshot = sessionRuntime.session.snapshot();
    io.to(room).emit('session-state', { ...snapshot });
    sessionRuntime.persist();
  };
  // Jeder sieht denselben KI-Schalter, auch wenn ihn der Serverstart oder der Betrieb bewegt.
  const offAiSwitch = onAiOperatingModeChange(() => { io.to(editorsRoom('studio-session')).emit('ai-switch', aiSwitchState()); });
  sessionRuntime.delegations.onChange = broadcastDelegations;
  const delegationSweep = setInterval(() => { sessionRuntime.delegations.all(); }, 1000);
  delegationSweep.unref?.();
  io.on('close', () => { offAiSwitch(); clearInterval(delegationSweep); sessionRuntime.delegations.onChange = () => {}; });
  return {
    getSfuHealth: () => ({ ...sfuHealth }),
    io,
    getActiveSocketConnections: () => socketLiveness.online(),
    ensureMixerHolderNow: () => ensureMixerHolderOutside(),
    socketLiveness: () => socketLiveness.lastEvaluation(),
    close,
  };
}
