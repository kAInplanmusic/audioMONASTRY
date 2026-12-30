import type { DeskNowTitle, HandoffEntry, HandoffState } from '../core/session/djHandoff';
import { setAudioSession } from '../core/platform/audioSession';
import { applyServerAiMode } from '../core/ai/aiMode';
import { openBrowserWebSocket } from '../core/transport/browserWebSocket';
import type { PrivateMonitorSignal } from '../core/audio/monitor/privateMonitorTransport';
import type { PluginDelegation } from '../core/session/pluginDelegation';
import { withMusicOpus } from '../core/transport/opusMusicSdp';
import { io, Socket } from 'socket.io-client';
import { random } from './random';
import { WebRTCMessage } from '../types/protocol';
import { SOCKET_IO_SIGNALING_URL } from '../config/runtime';
import type { MediasoupTransport } from '../core/transport/MediasoupTransport';
import { isListenerMode, listenerModeForPath, normalizeSessionMode, type SessionMode } from '../core/session/listenerMode';
import { setSessionIdentity } from '../core/session/sessionIdentity';
import { createPluginRevisionTracker } from '../core/session/pluginRevisionTracker';
import { rtcConfig, refreshIceConfig } from '../config/webrtc';
import {
  RECOVERY_DEFAULTS,
  createRecoveryState,
  isConnectionHealthy,
  nextRecoveryDecision,
  type IceConnectionStateLike,
  type PeerConnectionStateLike,
  type RecoveryState,
} from '../core/transport/connectionRecovery';

/** Sitzungskennung aus der `o=`-Zeile; ein ICE-Neustart behält sie, ein neuer Aufbau nicht. */
const sdpSessionId = (sdp: unknown): string => (typeof sdp === 'string' ? /^o=\S+ (\S+)/m.exec(sdp)?.[1] ?? '' : '');

type SessionPeer = { socketId: string; userId: string };
type SessionInfo = { members: SessionPeer[]; full: boolean; joined: boolean; slots?: Record<string, number>; names?: Record<string, string> };
// T-0009/AD-N3 (Tropfen 1): Socket.io-Session-Payloads typisiert (statt `any`).
// Server-Quelle: server.ts join-session/peer-joined/peer-left/session-full-Handler.
type SessionMembersPayload = {
  members?: Array<{ socketId: string; userId: string }>;
  mainOutUserId?: string;
  /** Fester Platz 1..4 je Nutzer (Nummer/Farbe), vom Server vergeben. */
  slots?: Record<string, number>;
  /** Name aus der Anmeldung je Nutzer (nur Anzeige). */
  names?: Record<string, string>;
  max?: number;
};
type PeerJoinedPayload = {
  socketId: string;
  userId: string;
};
type PeerLeftPayload = { socketId: string };
type SessionFullPayload = { max?: number };
type PluginStatePayload = { pluginId?: unknown; state?: unknown; senderId?: unknown; [key: string]: unknown };

export const SESSION_FEEDBACK = {
  'rbac-denied': 'Die Aktion ist mit deiner aktuellen Studio-Rolle nicht erlaubt.',
  'session-join-denied': 'Diese Verbindung ist bereits im Studio angemeldet.',
  'store-rejected': 'Der Studio-Speicher hat die Änderung abgelehnt.',
  'main-out-update-rejected': 'Der Server hat die Änderung am Main-Ausgang abgelehnt.',
  'monitor-signal-denied': 'Der Server hat das private Monitor-Signal abgelehnt.',
  'session-reset': 'Die Studio-Sitzung wurde zurückgesetzt. Der aktuelle Stand wird geladen.',
} as const;
type SessionFeedbackEvent = keyof typeof SESSION_FEEDBACK;

/** `stopped`: getrennt, und socket.io verbindet nicht von selbst neu. `denied`: kein gültiger Zugang. */
export type ConnectionState = 'online' | 'reconnecting' | 'stopped' | 'denied';

class WebRTCManager {
  private socket: Socket | null = null;
  private peerConnections: Map<string, RTCPeerConnection> = new Map();
  private dataChannels: Map<string, RTCDataChannel> = new Map();
  private localStream: MediaStream | null = null;
  private lastActivitySentAt = 0;
  // K-2/K-5: Server-autoritative Plugin-Locks (Client optimistisch, Server siegt).
  private pluginLockListeners = new Set<(msg: any) => void>();
  /** Session-Ausgänge: letzte eigene Meldung (wird nach jedem Join erneut gesendet). */
  private endpointReport: Record<string, unknown> | null = null;
  private sessionEndpointsListeners = new Set<(msg: any) => void>();
  /** Letzte Ausgänge-Liste vom Server – neue Zuhörer (z. B. ein spät geöffnetes Panel) bekommen sie sofort. */
  private lastSessionEndpoints: unknown = null;
  private outputBusyListeners = new Set<() => void>();
  private workletWatchdogListeners = new Set<(msg: unknown) => void>();
  private workletWatchdogResetListeners = new Set<(msg: unknown) => void>();
  private pluginSettingsListeners = new Set<(msg: any, answer?: 'ack' | 'rejected' | 'offline') => void>();
  private pluginUndoStateListeners = new Set<(msg: any) => void>();
  private captureLaneListeners = new Set<(msg: any) => void>();
  private captureRejectedListeners = new Set<(msg: any) => void>();
  private storeUpdateListeners = new Set<(msg: any) => void>();
  // IDEA-2026-10-07-A-F1: Capture-Relay (Eingaben an den Capture-Halter, gespiegelter Vorschlag).
  private captureRelayListeners = new Set<(msg: unknown) => void>();
  private monitorSignalListeners = new Set<(signal: PrivateMonitorSignal) => void>();
  private pluginUnlockListeners = new Set<(msg: any) => void>();
  private pluginLocksSyncListeners = new Set<(msg: any) => void>();
  // ARCH-#1: Lock-Denial (Server lehnt optimistischen Lock ab) — ohne diesen
  // Listener bliebe der lokale Lock aktiv und desynced von der Server-Truth.
  private pluginLockDeniedListeners = new Set<(msg: any) => void>();
  // COLLAB-P0-001: serverautoritativer State – Event-ID/Sequenz je Sendung
  // (Dedupe/Ordnung) und Snapshot-/Ablehnungs-Listener für den Reconnect-Resync.
  private stateSequence = 0;
  private sessionStateListeners = new Set<(snap: any) => void>();
  private pluginStateRejectedListeners = new Set<(msg: any) => void>();
  /**
   * COLLAB-P0-005: zuletzt gesehene Server-Revision je Plugin (optimistische
   * Nebenläufigkeit). Der Server lehnt einen Send ab, dessen `baseRevision`
   * nicht zum Stand DIESES Plugins passt, und schickt den kanonischen Stand
   * zurück — damit ist der Verlierer nicht still, sondern kann neu aufsetzen.
   * Ohne dieses Gedächtnis könnte der Client die Basis gar nicht mitschicken.
   */
  private pluginRevisions = createPluginRevisionTracker();
  /**
   * COLLAB-P0-005: Sends, die auf eine Bestätigung warten — für die genau
   * EINE Wiederholung nach einer Ablehnung. Mehr als ein Eintrag je Plugin
   * wäre falsch (jede Plugin-ID hat genau einen offenen Schreibvorgang).
   */
  private pendingPluginStateSends = new Map<string, { payload: Record<string, unknown>; attempts: number }>();
  // COLLAB-P0-003: ICE-/Verbindungs-Recovery je Peer (Backoff, kein Doppel-PC).
  private recoveryStates = new Map<string, RecoveryState>();
  private recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Peers mit bereits geplantem Neuaufbau. */
  private recoveryPlanned = new Set<string>();

  private sessionUserId = `user-${random().toString(36).slice(2, 8)}`;

  /** Stabile Session-Identität des lokalen Users (für Locking/Audit). */
  public get userId(): string {
    return this.sessionUserId;
  }

  /** P0-1: Server-autoritativer Main-Out-Owner (mixerMONK-Lock-Owner = DJ). */
  public get mainOutOwnerId(): string {
    return this.mainOutUserId;
  }

  /** P0-1: Darf dieser Client den Main-Sound-Out steuern? */
  public get isMainOutOwner(): boolean {
    return this.mainOutUserId.length > 0 && this.sessionUserId === this.mainOutUserId;
  }

  /** Listener-Ziel: die User-ID, die den Main-Stream sendet (= Main-Out-Owner). */
  public get hostId(): string {
    return this.mainOutUserId;
  }

  private sessionMembers: SessionPeer[] = [];
  private sessionFull = false;
  private sessionJoined = false;
  private localAudioStarted = false;
  // MASTEROUTMAINSTREAM: eigener Listen-Modus für /master-out – zählt nicht zu
  // den 4 Session-Usern, sendet selbst nichts und verbindet sich nur zum Host.
  private masterOutMode = false;
  // VISUALOUTMAINSTREAM (Ghostuser 6): gleicher Listen-Modus für /visual-out –
  // empfängt den Video-Producer (Canvas-Liveshow) und zählt nicht als User.
  private visualOutMode = false;
  private sfuMode = false;
  private sfu: MediasoupTransport | null = null;
  private sfuSubscribed = new Set<string>();
  // P4-1/P4-2: Main-Stream (DJ sendet an Listener). Kein Rollensystem.
  private mainStream: MediaStream | null = null;
  private mainOutUserId: string = '';
  private mainOutUpdateListeners = new Set<(msg: any) => void>();
  /** R16 §P3: peak/RMS of the finished backend master block, numbers only. */
  private waveformPeakListeners = new Set<(msg: any) => void>();
  private takeoverAskListeners = new Set<(msg: any) => void>();
  private takeoverResultListeners = new Set<(msg: any) => void>();
  private handoffState: HandoffState = { entries: [], desk: null };
  private handoffListeners = new Set<() => void>();
  private sessionNavListeners = new Set<(msg: any) => void>();
  private remoteModes = new Map<string, SessionMode>();
  private connectionErrorListeners = new Set<(message: string) => void>();
  private lastConnectionError = '';
  /** Ohne Signalisierung (kein Socket) gibt es nichts zu melden. */
  private connectionState: ConnectionState = 'online';
  private connectionStateListeners = new Set<(state: ConnectionState) => void>();
  private readonly sessionFeedbackListeners = new Set<(message: string, event: SessionFeedbackEvent) => void>();

  public onSessionFeedback(listener: (message: string, event: SessionFeedbackEvent) => void): () => void {
    this.sessionFeedbackListeners.add(listener);
    return () => { this.sessionFeedbackListeners.delete(listener); };
  }
  public onConnectionError(cb: (message: string) => void): () => void {
    this.connectionErrorListeners.add(cb);
    if (this.lastConnectionError) cb(this.lastConnectionError);
    return () => { this.connectionErrorListeners.delete(cb); };
  }
  /** Verbindungsstand des Studio-Sockets; neue Zuhörer bekommen den aktuellen Stand sofort. */
  public onConnectionState(cb: (state: ConnectionState) => void): () => void {
    this.connectionStateListeners.add(cb);
    cb(this.connectionState);
    return () => { this.connectionStateListeners.delete(cb); };
  }
  private setConnectionState(state: ConnectionState): void {
    this.connectionState = state;
    this.connectionStateListeners.forEach((cb) => cb(state));
  }
  /** Sofort neu verbinden, statt auf den nächsten Versuch von socket.io zu warten. */
  public reconnectNow(): void {
    if (!this.socket || this.socket.connected) return;
    this.socket.disconnect().connect();
  }
  private reportConnectionError(message: string): void {
    this.lastConnectionError = message;
    this.connectionErrorListeners.forEach((cb) => cb(message));
  }

  /**
   * Clock-Sync (NTP-artig): der Client misst seinen Offset zur Serveruhr.
   * `sendClockPing()` schickt t0, der Server antwortet mit t1/t2, t3 entsteht beim
   * Empfang - die Auswertung macht `masterClock.applyServerClock`.
   */
  private readonly clockPongListeners: ((data: unknown) => void)[] = [];

  public addClockPongListener(listener: (data: unknown) => void): () => void {
    this.clockPongListeners.push(listener);
    return () => {
      const idx = this.clockPongListeners.indexOf(listener);
      if (idx >= 0) this.clockPongListeners.splice(idx, 1);
    };
  }

  /** Sendet einen Clock-Ping (t0 = lokale Sendezeit). */
  public sendClockPing(): boolean {
    if (!this.socket?.connected) return false;
    this.socket.emit('clock-ping', { t0: performance.now() });
    return true;
  }

  /** Letzte gemessene One-Way-Netzlatenz (RTT/2) in ms – für Telemetrie. */
  public lastRttMs = 0;

  /**
   * AM-E3-4: Adaptiver Jitter-Buffer für eingehende Audio-Receiver (Chromium).
   * `jitterBufferTarget` gibt dem Browser ein Ziel vor (50 ms = stabil bei
   * 4-User-Last, ohne die Sprach-/Cue-Latenz unnötig zu sprengen). Firefox/
   * Safari ignorieren die Eigenschaft (Standard-JitterBuffer bleibt aktiv).
   */
  public jitterBufferTargetMs = 50;

  public setJitterBufferTarget(ms: number): void {
    this.jitterBufferTargetMs = Math.max(10, Math.min(200, ms));
    for (const pc of this.peerConnections.values()) {
      for (const receiver of pc.getReceivers()) this.applyJitterBuffer(receiver);
    }
  }

  private applyJitterBuffer(receiver: RTCRtpReceiver): void {
    try {
      const r = receiver as RTCRtpReceiver & { jitterBufferTarget?: number };
      if ('jitterBufferTarget' in r) {
        r.jitterBufferTarget = this.jitterBufferTargetMs;
      }
    } catch { /* Browser ohne jitterBufferTarget (Firefox/Safari) */ }
  }

  // State-Sync-Coalescing: Hochfrequente Parameter-Updates (Slider/Automation)
  // werden pro Typ gebündelt und einmal pro Frame geflusht. Das senkt die
  // Message-Rate auf ~60 Hz und reduziert Jitter für alle 4 User.
  private pendingState = new Map<string, unknown>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly STATE_FLUSH_MS = 16;

  public onRemoteStream: (stream: MediaStream, senderId: string) => void = () => {};
  public onDataChannelMessage: (message: any) => void = () => {};
  // Mehrfach-Listener (F2-Fix): Mehrere Verbraucher (SessionSync, ModuleState,
  // Transport-Adapter) können gleichzeitig Peer-Nachrichten empfangen.
  private dataChannelListeners = new Set<(message: any) => void>();

  public addDataChannelListener(cb: (message: any) => void): () => void {
    this.dataChannelListeners.add(cb);
    return () => { this.dataChannelListeners.delete(cb); };
  }

  private dispatchDataMessage(data: any, sourceSocketId?: string): void {
    if (!data || typeof data !== 'object') return;
    if (typeof data.type !== 'string' || data.type.length === 0 || data.type.length > 128) return;
    // Von einem konkreten DataChannel stammende Nachrichten dürfen senderId
    // nicht spoofen: der Server-/Session-Context bestimmt den echten Absender.
    if (sourceSocketId) {
      const peer = this.sessionMembers.find((m) => m.socketId === sourceSocketId);
      if (!peer) {
        console.warn('[webrtc] DataChannel-Nachricht von unbekanntem Peer verworfen.', { sourceSocketId, type: data.type });
        return;
      }
      if (data.senderId !== undefined && String(data.senderId) !== peer.userId) {
        console.warn('[webrtc] DataChannel-Nachricht mit gespoofter senderId verworfen.', {
          sourceSocketId,
          claimedSender: data.senderId,
          actualUser: peer.userId,
          type: data.type,
        });
        return;
      }
      data = { ...data, senderId: peer.userId };
    }
    this.onDataChannelMessage(data);
    this.dataChannelListeners.forEach((l) => l(data));
  }
  /** Wird bei jeder Änderung der Session (Join/Peer-Join/Peer-Left/Voll) aufgerufen. */
  // `onSessionUpdate` ist als Getter/Setter unten definiert (Replay des letzten
  // Stands beim Abo – COLLAB-P0-002).

  constructor() {
    // F5-Fix: Die Kollaborations-UserId ist zugleich das Rate-Limit-Kennzeichen
    // der REST-Aufrufe (`x-session-id`, siehe src/core/session/sessionIdentity.ts).
    // Ohne sie zaehlte der Server alle vier Session-Nutzer auf EIN Budget, weil
    // sie sich denselben Master-Token teilen.
    setSessionIdentity(this.sessionUserId);
    // '' (empty string) means "same origin" — resolve to io() default so the
    // browser connects to the current host (works on Hetzner, Cloud Run, ...).
    if (SOCKET_IO_SIGNALING_URL !== null) {
      this.socket = io(SOCKET_IO_SIGNALING_URL || undefined, {
        // Der Express-Hauptserver (server.ts) mountet das WebRTC-Signaling
        // IMMER auf /webrtc-signaling – egal ob Dev (localhost:8080) oder
        // Prod (same-origin). Der Pfad ist daher fix, nur die URL variiert.
        path: '/webrtc-signaling',
        autoConnect: true,
        transports: ['websocket', 'polling'],
      });
      this.setupSignaling();
      this.setupActivityHeartbeat();
      // COLLAB-P0-003: autoritative ICE-/TURN-Konfiguration vom Server holen
      // (best-effort; ohne Antwort bleibt das statische STUN aktiv).
      void refreshIceConfig(this.sessionUserId);
      // Mikrofon wird NICHT im Konstruktor angefragt: iOS-Safari verlangt
      // eine User-Geste. App.tsx ruft startLocalAudio() nach "Studio betreten".
    }
  }

  private setupActivityHeartbeat() {
    if (typeof window === 'undefined') return;

    const signalActivity = () => {
      if (!this.socket?.connected) return;
      const now = Date.now();
      if (now - this.lastActivitySentAt < 60000) return;
      this.lastActivitySentAt = now;
      this.socket.emit('activity');
    };

    ['pointerdown', 'keydown', 'touchstart'].forEach((eventName) => {
      window.addEventListener(eventName, signalActivity, { passive: true });
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') signalActivity();
    });
  }

  private async initLocalAudio(deviceId?: string) {
    try {
      // Geräte-Wahl: explizite deviceId (Settings) oder System-Default.
      const constraints: MediaStreamConstraints = deviceId
        ? { audio: { deviceId: { ideal: deviceId } } }
        : { audio: true };
      setAudioSession('play-and-record');
      this.localStream = await navigator.mediaDevices.getUserMedia(constraints);
      if (this.sfuMode && this.sfu) {
        this.localStream.getAudioTracks().forEach((track) => {
          this.sfu?.sendAudioTrack(track, 'voice').catch((e) => console.warn('SFU produce fehlgeschlagen:', e));
        });
      }
    } catch (err) {
      setAudioSession('playback');
      console.warn('Mikrofon-Zugriff nicht möglich (iOS/Safari oder blockiert):', err);
    }
  }

  /**
   * Mikrofon nach User-Geste anfragen (wird von App.tsx beim Studio-Start
   * aufgerufen). `deviceId` wählt ein konkretes Eingabegerät (Settings).
   */
  public async startLocalAudio(deviceId?: string): Promise<void> {
    if (this.localAudioStarted) return;
    this.localAudioStarted = true;
    await this.initLocalAudio(deviceId);
  }

  /** P4-1: Host-Main-Stream an Peers/SFU senden (Host ruft nach Audio-Init auf). */
  public startMainStream(stream: MediaStream): void {
    this.mainStream = stream;
    // Main uses server-attested P2P output roles, including in SFU sessions.
    this.peerConnections.forEach((pc, id) => this.addMainTracksToPeer(pc, id));
  }

  /** P4-1: Aktueller Main-Stream (lokal) – für Tests/Debug. */
  public getMainStream(): MediaStream | null {
    return this.mainStream;
  }

  private addMainTracksToPeer(pc: RTCPeerConnection, targetId: string): void {
    let changed = false;
    for (const sender of pc.getSenders()) {
      if (sender.track && !this.canSendMainTrack(targetId, sender.track.kind)) {
        pc.removeTrack(sender);
        changed = true;
      }
    }
    if (!this.mainStream || !this.isMainOutOwner || isListenerMode(this.sessionMode())) {
      if (changed) void this.renegotiate(pc);
      return;
    }
    const existing = new Set(pc.getSenders().map((s) => s.track?.id).filter(Boolean));
    for (const track of this.mainStream.getTracks()) {
      if (this.canSendMainTrack(targetId, track.kind) && !existing.has(track.id)) {
        pc.addTrack(track, this.mainStream);
        changed = true;
      }
    }
    if (changed) void this.renegotiate(pc);
  }

  private canSendMainTrack(targetId: string, kind: string): boolean {
    // Main audio comes exclusively from the backend FLAC connection.
    return kind === 'video' && this.isMainOutOwner && this.remoteModes.get(targetId) === 'visual-out';
  }

  private deliverRemoteStream(stream: MediaStream, senderId: string): void {
    const mode = this.sessionMode();
    if (!isListenerMode(mode) || mode === 'master-out') return;
    const host = this.sessionMembers.find((m) => m.socketId === senderId && m.userId === this.mainOutUserId);
    if (!host) return;
    const tracks = stream.getTracks().filter(t => t.kind === 'video');
    if (tracks.length) {
      // A valid owner stream restores media delivery; UI clears only after play succeeds.
      this.lastConnectionError = '';
      this.onRemoteStream(new MediaStream(tracks), senderId);
    }
  }

  private async renegotiate(pc: RTCPeerConnection): Promise<void> {
    try {
      const offer = withMusicOpus(await pc.createOffer());
      await pc.setLocalDescription(offer);
      const targetId = [...this.peerConnections.entries()].find(([, p]) => p === pc)?.[0];
      if (targetId) this.socket?.emit('offer', { target: targetId, offer });
    } catch (e) {
      console.warn('[webrtc] Renegotiation fehlgeschlagen:', (e as Error).message);
    }
  }

  /** Ob der Media-Pfad aktuell über die SFU (Mediasoup) läuft. */
  public get isSfuMode(): boolean {
    return this.sfuMode;
  }

  /** MASTEROUTMAINSTREAM: Seite /master-out aktiviert den reinen Listen-Modus. */
  public setMasterOutMode(enabled: boolean): void {
    this.masterOutMode = enabled;
  }

  /** MASTEROUTMAINSTREAM: Ist dieser Client ein reiner Main-Listener? */
  public get isMasterOutMode(): boolean {
    return this.sessionMode() === 'master-out';
  }

  /** VISUALOUTMAINSTREAM: Seite /visual-out aktiviert den Visual-Listener (Ghostuser 6). */
  public setVisualOutMode(enabled: boolean): void {
    this.visualOutMode = enabled;
  }

  /** VISUALOUTMAINSTREAM: Ist dieser Client der Visual-Listener (Beamer)? */
  public get isVisualOutMode(): boolean {
    return this.sessionMode() === 'visual-out';
  }

  /** Aktuell anzumeldender Session-Modus (Listener zählen nicht zu den 4 Usern). */
  public sessionMode(): SessionMode {
    if (this.visualOutMode) return 'visual-out';
    if (this.masterOutMode) return 'master-out';
    // WICHTIG (COLLAB-P0-002): Der Modus kommt aus der ANDOCK-URL, nicht aus
    // einem Modul-Seiteneffekt. Vorher setzten VisualOutPage/MasterOutPage den
    // Modus beim Import; da main.tsx beide Seiten eager importiert, wurde JEDER
    // Client (auch '/') zum Listener und zaehlte nicht mehr als Session-User.
    if (typeof window !== 'undefined') return listenerModeForPath(window.location.pathname);
    return 'member';
  }

  /**
   * VisualMONK: Canvas-Liveshow als Track veröffentlichen (Ghostuser 6).
   * SFU-Modus → Video-Producer; P2P → Track in den Main-Stream legen und per
   * Renegotiation an alle Peers senden.
   */
  public publishVisualTrack(track: MediaStreamTrack): void {
    if (this.sfuMode && this.sfu) {
      this.sfu.sendVideoTrack(track).catch((e) => console.warn('SFU visual produce fehlgeschlagen:', e));
      return;
    }
    const others = this.mainStream ? this.mainStream.getTracks().filter((t) => t.id !== track.id) : [];
    this.mainStream = new MediaStream([...others, track]);
    this.peerConnections.forEach((pc, id) => this.addMainTracksToPeer(pc, id));
  }

  /**
   * Schaltet den Transport-Modus um:
   *   p2p  – Full-Mesh-WebRTC (DataChannels + Media), bisheriges Verhalten.
   *   sfu  – Session-/State-Sync weiter über /webrtc-signaling (Socket-Relay),
   *          Media über den Mediasoup-SFU-Transport (Producer/Consumer).
   */
  public setSfuMode(enabled: boolean, sfu?: MediasoupTransport | null): void {
    // DA-220: Laufende P2P-State-Flushes vor dem Moduswechsel stoppen, damit keine
    // verspäteten Nachrichten mehr über alte DataChannels gesendet werden, während
    // die PeerConnections geschlossen/geleert werden.
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pendingState.clear();

    this.sfuMode = enabled;
    this.sfu = enabled ? (sfu ?? null) : null;
    this.sfuSubscribed.clear();

    if (enabled) {
      // Bestehende P2P-Verbindungen schließen – Media läuft jetzt über die SFU.
      for (const [id] of this.peerConnections) {
        if (!isListenerMode(this.remoteModes.get(id) ?? 'member')) this.closePeerConnection(id);
      }

      if (this.sfu) {
        this.sfu.onProducersChanged = (producers) => this.syncSfuSubscriptions(producers);
        // Falls lokales Mikro schon offen ist: als Producer anbieten.
        if (this.localStream) {
          this.localStream.getAudioTracks().forEach((track) => {
            this.sfu?.sendAudioTrack(track, 'voice').catch((e) => console.warn('SFU produce fehlgeschlagen:', e));
          });
        }
        this.syncSfuSubscriptions(this.sfu.knownRemoteProducers());
      }
    } else if (this.sfu) {
      this.sfu.onProducersChanged = () => {};
    }
  }

  /** Abonniert fremde SFU-Producer und meldet deren Tracks als Remote-Streams. */
  private syncSfuSubscriptions(producers: { producerId: string; kind: string }[]): void {
    if (!this.sfu) return;
    for (const p of producers) {
      // SFU producers lack an attested output/owner identity. Audio stays P2P.
      if (p.kind === 'audio' || this.sessionMode() !== 'visual-out') continue;
      if (this.sfuSubscribed.has(p.producerId)) continue;
      this.sfuSubscribed.add(p.producerId);
      this.sfu.subscribeToPeer(p.producerId)
        .then((track) => {
          if (track?.kind === 'video' && this.sfuMode && this.sessionMode() === 'visual-out') {
            this.onRemoteStream(new MediaStream([track]), p.producerId);
          }
        })
        .catch((e) => {
          // DA-221: Fehlgeschlagene Subscription wieder versuchen (nicht ewig blockieren).
          this.sfuSubscribed.delete(p.producerId);
          console.warn('SFU consume fehlgeschlagen, Retry geplant:', e);
          setTimeout(() => {
            if (this.sfu && !this.sfuSubscribed.has(p.producerId)) {
              this.syncSfuSubscriptions(this.sfu.knownRemoteProducers());
            }
          }, 2000);
        });
    }
  }

  /**
   * COLLAB-P0-002: Der Socket verbindet/joined bereits beim Modul-Init, App.tsx
   * abonniert `onSessionUpdate` erst beim Mount. Die Zuweisung liefert deshalb
   * sofort den zuletzt bekannten Stand nach — sonst bliebe der Zähler auf dem
   * Initialwert stehen, wenn der Join vor dem Abo passiert ist.
   */
  private lastSessionInfo: SessionInfo | null = null;
  private sessionSlots: Record<string, number> = {};
  private sessionNames: Record<string, string> = {};
  private onSessionUpdateCallback: (info: SessionInfo) => void = () => {};

  set onSessionUpdate(cb: (info: SessionInfo) => void) {
    this.onSessionUpdateCallback = cb;
    if (this.lastSessionInfo) cb({ ...this.lastSessionInfo, members: [...this.lastSessionInfo.members] });
  }

  get onSessionUpdate(): (info: SessionInfo) => void {
    return this.onSessionUpdateCallback;
  }

  private emitSessionUpdate() {
    const info: SessionInfo = {
      members: [...this.sessionMembers],
      full: this.sessionFull,
      joined: this.sessionJoined,
      slots: this.sessionSlots,
      names: this.sessionNames,
    };
    this.lastSessionInfo = info;
    this.onSessionUpdateCallback({ ...info, members: [...info.members] });
  }

  private setupSignaling() {
    if (!this.socket) return;
    this.connectionState = 'reconnecting';

    // Ein Raum pro Sitzung: Nach dem Connect automatisch der festen
    // Studio-Session beitreten (kein Raum-Erstellen im UI).
    this.socket.on('connect', () => {
      this.setConnectionState('online');
      this.socket?.emit('join-session', { userId: this.sessionUserId, mode: this.sessionMode() });
      // Session-Ausgänge: Meldung NACH dem Join, sonst verwirft der Server sie.
      if (this.endpointReport) this.socket?.emit('endpoint-report', this.endpointReport);
    });

    // Serverautoritative Kennung (sub-Claim der Anmeldung) übernehmen. Der
    // Server ignoriert die selbst erzeugte Kennung; alle Halterprüfungen
    // vergleichen mit `userId`, darum muss sie dieselbe sein wie beim Server.
    this.socket.on('session-identity', (data: { userId?: unknown }) => {
      const id = String(data?.userId ?? '').trim();
      if (!id || id === this.sessionUserId) return;
      this.sessionUserId = id;
      setSessionIdentity(id);
      this.emitSessionUpdate();
    });

    this.socket.on('session-members', (data: SessionMembersPayload) => {
      this.sessionFull = false;
      this.sessionJoined = true;
      this.sessionMembers = Array.isArray(data?.members)
        ? data.members
            .map((m) => ({ socketId: String(m?.socketId ?? ''), userId: String(m?.userId ?? '') }))
            .filter((m) => m.socketId.length > 0)
        : [];
      // ROLLENSYSTEM ENTFERNT: keine selfRole/hostUserId mehr – nur der
      // Main-Out-Owner (mixerMONK-Lock-Owner) ist für Listener relevant.
      if (typeof data?.mainOutUserId === 'string') this.mainOutUserId = data.mainOutUserId;
      if (data?.slots && typeof data.slots === 'object') this.sessionSlots = data.slots;
      this.sessionNames = data?.names && typeof data.names === 'object' ? data.names : {};
      this.peerConnections.forEach((pc, id) => this.addMainTracksToPeer(pc, id));
      this.emitSessionUpdate();
      if (isListenerMode(this.sessionMode())) {
        // Listener (Ghostuser 5/6): nur mit dem Main-Out-Owner (DJ) verbinden.
        const host = this.sessionMembers.find((m) => m.userId === this.mainOutUserId);
        if (host) void this.connectToPeer(host.socketId);
        return;
      }
      // Full-Mesh: mit allen bereits anwesenden Peers verbinden.
      this.sessionMembers.forEach((m) => {
        if (m.socketId !== this.socket?.id) this.connectToPeer(m.socketId);
      });
    });

    // DCT-102: Socket.io-Relay-Fallback für Plugin-/AUTO_AI-State.
    this.socket.on('plugin-state', (data: PluginStatePayload) => {
      if (!data || typeof data !== 'object') return;
      // COLLAB-P0-005: den Stand mitnehmen, den ANDERE gerade geschrieben haben.
      // Der Relayed-Payload trägt die Revision des Schreibvorgangs (dieselbe
      // Zahl, die der Server als Basis für dieses Plugin erwartet).
      const relayPluginId = (data as { pluginId?: unknown }).pluginId;
      const relayRevision = (data as { revision?: unknown }).revision;
      if (typeof relayPluginId === 'string' && typeof relayRevision === 'number') {
        this.pluginRevisions.observe(relayPluginId, relayRevision);
      }
      this.dispatchDataMessage(data);
    });

    // K-2/K-5: Server-autoritative Lock-Replikation.
    // Clock-Sync: Antwort des Servers an die Horcher weitergeben (siehe sendClockPing).
    this.socket.on('clock-pong', (data: any) => this.clockPongListeners.forEach((l) => l(data)));
    this.socket.on('monitor-signal', (signal: PrivateMonitorSignal) => { this.monitorSignalListeners.forEach(listener => listener(signal)); });
    this.socket.on('ai-switch', (data: unknown) => applyServerAiMode(data));
    this.socket.on('plugin-lock', (data: any) => this.pluginLockListeners.forEach((l) => l(data)));
    // Ein zweites Gerät will diese Main-Ausgangsadresse: Lebenszeichen, sonst gibt der Server sie frei.
    this.socket.on('output-probe', (ack?: () => void) => { ack?.(); });
    this.socket.on('output-busy', () => this.outputBusyListeners.forEach((l) => l()));
    this.socket.on('worklet-watchdog', (data: unknown) => this.workletWatchdogListeners.forEach((l) => l(data)));
    this.socket.on('worklet-watchdog-reset', (data: unknown) => this.workletWatchdogResetListeners.forEach((l) => l(data)));
    this.socket.on('plugin-settings', (data: any) => this.pluginSettingsListeners.forEach((l) => l(data)));
    // SP-P2-03: Bestätigung des eigenen Stands (Serverrevision) – gleiche Übernahmeregel.
    this.socket.on('plugin-settings-ack', (data: any) => this.pluginSettingsListeners.forEach((l) => l(data, 'ack')));
    this.socket.on('plugin-undo-state', (data: any) => this.pluginUndoStateListeners.forEach((l) => l(data)));
    this.socket.on('capture-automation-lane', (data: any) => this.captureLaneListeners.forEach((l) => l(data)));
    this.socket.on('capture-automation-rejected', (data: any) => this.captureRejectedListeners.forEach((l) => l(data)));
    this.socket.on('plugin-undo-states', (data: any) => {
      if (!Array.isArray(data?.states)) return;
      for (const state of data.states) this.pluginUndoStateListeners.forEach((l) => l(state));
    });
    this.socket.on('store-update', (data: any) => this.storeUpdateListeners.forEach((l) => l(data)));
    this.socket.on('capture-relay', (data: unknown) => this.captureRelayListeners.forEach((l) => l(data)));
    this.socket.on('session-endpoints', (data: any) => {
      this.remoteModes.clear();
      if (Array.isArray(data?.endpoints)) {
        for (const endpoint of data.endpoints) {
          if (typeof endpoint?.socketId === 'string') this.remoteModes.set(endpoint.socketId, normalizeSessionMode(endpoint.mode));
        }
      }
      this.peerConnections.forEach((pc, id) => this.addMainTracksToPeer(pc, id));
      this.lastSessionEndpoints = data;
      this.sessionEndpointsListeners.forEach((l) => l(data));
    });
    this.socket.on('plugin-unlock', (data: any) => this.pluginUnlockListeners.forEach((l) => l(data)));
    this.socket.on('plugin-locks-sync', (data: any) => this.pluginLocksSyncListeners.forEach((l) => l(data)));
    // ARCH-#1: Lock-Denial weiterreichen (Server-Ablehnung des optimistischen Locks).
    this.socket.on('plugin-lock-denied', (data: any) => this.pluginLockDeniedListeners.forEach((l) => l(data)));
    this.socket.on('plugin-lock-transfer-denied', (data: any) => this.pluginLockDeniedListeners.forEach((l) => l(data)));
    // COLLAB-P0-001: vollständiger Session-Snapshot (Join/Reconnect/Resync) und
    // deterministische Ablehnung (Duplikat/verspätet/Lock) weiterreichen.
    // COLLAB-P0-005: der Snapshot ist die dritte Quelle für die Plugin-Revisionen
    // (neben Broadcast und Ack) — beim Join/Reconnect lernt der Client hier den
    // Stand aller Plugins auf einmal.
    this.socket.on('plugin-delegations', (data: any) => {
      if (Array.isArray(data?.records)) this.setDelegations(data.records);
    });
    for (const event of Object.keys(SESSION_FEEDBACK) as SessionFeedbackEvent[]) {
      this.socket.on(event, () => {
        if (event === 'session-reset') {
          this.resetPluginRevisions();
          this.setDelegations([]);
          this.delegationExecution.clear();
        }
        this.sessionFeedbackListeners.forEach(listener => listener(SESSION_FEEDBACK[event], event));
        if (event === 'session-reset' || event === 'rbac-denied' || event === 'main-out-update-rejected') {
          this.requestSessionResync();
        }
      });
    }
    this.socket.on('plugin-settings-rejected', (data: any) => {
      this.pluginSettingsListeners.forEach((l) => l(data, 'rejected'));
      // A rejected optimistic write must be replaced by the server's settings.
      this.requestSessionResync();
    });
    this.socket.on('session-state', (data: any) => {
      this.observeSessionStateRevisions(data);
      this.sessionStateListeners.forEach((l) => l(data));
    });
    // COLLAB-P0-005: Bestätigung des EIGENEN Schreibvorgangs. Ohne diesen
    // Listener bliebe der Send für immer als "in Flug" gezählt und die Basis
    // würde bei jedem weiteren Send fälschlich hochgezählt.
    this.socket.on('plugin-state-ack', (data: any) => {
      if (!data || typeof data !== 'object') return;
      const pluginId = typeof data.pluginId === 'string' ? data.pluginId : '';
      if (!pluginId) return;
      const revision = typeof data.revision === 'number' ? data.revision : undefined;
      this.pluginRevisions.confirmLocalWrite(pluginId, revision);
      this.pendingPluginStateSends.delete(pluginId);
    });
    // COLLAB-P0-005: Ablehnung — kanonischen Stand übernehmen und genau einmal
    // wiederholen, dann aufgeben (keine Schleife).
    this.socket.on('plugin-state-rejected', (data: any) => {
      this.handlePluginStateRejected(data);
      this.pluginStateRejectedListeners.forEach((l) => l(data));
    });
    // P0-1: Server-validierte Main-Out-Parameter (nur MixerMONK darf senden;
    // alle Clients empfangen den autoritativen Broadcast).
    this.socket.on('main-out-update', (data: any) => this.mainOutUpdateListeners.forEach((l) => l(data)));
    this.socket.on('waveform-peak', (data: any) => this.waveformPeakListeners.forEach((l) => l(data)));
    this.socket.on('dj-handoff', (data: HandoffState) => {
      if (!Array.isArray(data?.entries)) return;
      this.handoffState = data;
      this.handoffListeners.forEach((l) => l());
    });
    this.socket.on('plugin-takeover-ask', (data: any) => this.takeoverAskListeners.forEach((l) => l(data)));
    this.socket.on('plugin-takeover-result', (data: any) => this.takeoverResultListeners.forEach((l) => l(data)));
    // COLLAB-P1-004: aktive Plugin-Navigation anderer Session-User anzeigen.
    this.socket.on('session-nav', (data: any) => this.sessionNavListeners.forEach((l) => l(data)));
    // P0-1 (revidiert): Main-Out-Owner bei jedem Lock-Wechsel vom Server
    // übernehmen (mixer-Lock-Owner = DJ; kein Admin-Fallback).
    this.socket.on('main-out-owner', (data: any) => {
      if (data && typeof data === 'object' && typeof data.userId === 'string') {
        this.mainOutUserId = data.userId;
        // The output listener closes its former-holder connection on transfer.
        // Close the matching sender side too; reusing it on a later re-acquire
        // races a fresh listener offer against renegotiation of a stale ICE pair.
        if (!isListenerMode(this.sessionMode()) && !this.isMainOutOwner) {
          for (const id of [...this.peerConnections.keys()]) {
            if (isListenerMode(this.remoteModes.get(id) ?? 'member')) this.closePeerConnection(id);
          }
        }
        this.peerConnections.forEach((pc, id) => this.addMainTracksToPeer(pc, id));
        if (isListenerMode(this.sessionMode())) {
          // A lock transfer need not change membership. Rebind to the new
          // server-attested holder now, rather than waiting for another join.
          const host = this.sessionMembers.find(member => member.userId === this.mainOutUserId);
          for (const id of [...this.peerConnections.keys()]) {
            if (id !== host?.socketId) this.closePeerConnection(id);
          }
          if (host) void this.connectToPeer(host.socketId);
        }
        this.emitSessionUpdate();
      }
    });

    this.socket.on('peer-joined', (data: PeerJoinedPayload) => {
      const peer: SessionPeer = { socketId: String(data?.socketId ?? ''), userId: String(data?.userId ?? data?.socketId ?? '') };
      if (!peer.socketId || peer.socketId === this.socket?.id) return;
      if (!this.sessionMembers.some((m) => m.socketId === peer.socketId)) {
        this.sessionMembers = [...this.sessionMembers, peer];
        this.emitSessionUpdate();
      }
      if (isListenerMode(this.sessionMode())) {
        // Listener (Ghostuser 5/6): nur auf den Main-Out-Owner reagieren.
        if (peer.userId === this.mainOutUserId) void this.connectToPeer(peer.socketId);
        return;
      }
      this.connectToPeer(peer.socketId);
    });

    this.socket.on('peer-left', (data: PeerLeftPayload) => {
      const socketId = String(data?.socketId ?? '');
      if (!socketId) return;
      this.closePeerConnection(socketId);
      this.sessionMembers = this.sessionMembers.filter((m) => m.socketId !== socketId);
      this.emitSessionUpdate();
    });

    this.socket.on('session-full', (data: SessionFullPayload) => {
      this.sessionFull = true;
      this.sessionJoined = false;
      this.sessionMembers = [];
      this.resetPluginRevisions();
      this.emitSessionUpdate();
      console.warn(`Session voll (max. ${data?.max ?? 4} User).`);
    });

    this.socket.on('offer', async (data) => {
      if (isListenerMode(this.sessionMode()) && !this.sessionMembers.some(member =>
        member.socketId === data?.sender && member.userId === this.mainOutUserId)) return;
      // senderMode is overwritten by server/realtime.ts from socket.data.sessionMode.
      this.remoteModes.set(data.sender, normalizeSessionMode(data?.senderMode));
      // Die Gegenseite hat neu aufgebaut (andere SDP-Sitzung): die alte Verbindung samt ihrem Timer ist hinfällig.
      const known = sdpSessionId(this.peerConnections.get(data.sender)?.remoteDescription?.sdp);
      if (known && known !== sdpSessionId(data.offer?.sdp)) this.closePeerConnection(data.sender);
      const pc = this.createPeerConnection(data.sender);
      // Race-Guard: Bei simultanem Beitritt kann ein zweites Offer eintreffen,
      // während bereits ein Offer verarbeitet wird. Nur im Zustand 'stable'
      // darf ein Remote-Offer gesetzt werden.
      if (pc.signalingState !== 'stable') {
        console.warn('[webrtc] Offer außerhalb des erwarteten Zustands verworfen:', pc.signalingState);
        return;
      }
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(withMusicOpus(data.offer)));
        const answer = withMusicOpus(await pc.createAnswer());
        await pc.setLocalDescription(answer);
        this.socket?.emit('answer', { target: data.sender, answer });
      } catch (e) {
        console.warn('[webrtc] Offer/Answer fehlgeschlagen:', (e as Error).message);
        this.reportConnectionError('Main-Verbindung konnte nicht ausgehandelt werden.');
      }
    });

    this.socket.on('answer', async (data) => {
      const pc = this.peerConnections.get(data.sender);
      if (!pc) return;
      // Antwort nur annehmen, wenn lokal ein Offer offen ist (sonst Race).
      if (pc.signalingState !== 'have-local-offer') {
        console.warn('[webrtc] Answer außerhalb des erwarteten Zustands verworfen:', pc.signalingState);
        return;
      }
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(withMusicOpus(data.answer)));
      } catch (e) {
        console.warn('[webrtc] Answer setzen fehlgeschlagen:', (e as Error).message);
      }
    });

    this.socket.on('ice-candidate', (data) => {
      const pc = this.peerConnections.get(data.sender);
      if (!pc) return;
      try {
        pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      } catch (e) {
        console.warn('[webrtc] ICE-Kandidat verworfen:', (e as Error).message);
      }
    });

    this.socket.on('connect_error', (error) => {
      console.warn('Signaling connection failed:', error.message);
      this.reportConnectionError('Verbindung zum Studio fehlgeschlagen.');
      // Lehnt der Server ab, versucht socket.io es nicht noch einmal (`active` = false).
      this.setConnectionState(error.message === 'unauthorized' ? 'denied' : this.retryState());
    });

    if (typeof window !== 'undefined') window.addEventListener?.('pagehide', () => { this.socket?.emit('leaving'); });
    this.socket.on('disconnect', () => {
      this.setConnectionState(this.retryState());
      this.pluginSettingsListeners.forEach((l) => l(null, 'offline'));
      this.setDelegations([]);
      this.delegationExecution.clear();
      // Peers werden serverseitig per 'peer-left' benachrichtigt; lokal sauber aufräumen.
      for (const id of [...this.peerConnections.keys()]) this.closePeerConnection(id);
      this.dataChannels.clear();
      this.sessionMembers = [];
      this.sessionJoined = false;
      this.resetPluginRevisions();
      this.emitSessionUpdate();
    });
  }

  private retryState(): ConnectionState {
    return this.socket?.active === false ? 'stopped' : 'reconnecting';
  }

  private createPeerConnection(targetId: string): RTCPeerConnection {
    // COLLAB-P0-003: kein Doppel-PC – existiert schon eine lebende Verbindung,
    // wird sie zurückgegeben (ein Reconnect erzeugte sonst parallele PCs).
    const existing = this.peerConnections.get(targetId);
    if (existing && existing.iceConnectionState !== 'closed' && existing.iceConnectionState !== 'failed') {
      return existing;
    }
    if (existing) this.closePeerConnection(targetId);

    // ICE-Server aus der autoritativen Server-Konfiguration (STUN + optional
    // kurzlebiges TURN); Fallback auf öffentliches STUN, falls nicht geladen.
    const iceServers = (rtcConfig.iceServers && rtcConfig.iceServers.length > 0)
      ? rtcConfig.iceServers
      : [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.services.mozilla.com'] }];
    const pc = new RTCPeerConnection({ ...rtcConfig, iceServers });
    if (this.sessionMode() === 'visual-out') {
      pc.addTransceiver(this.sessionMode() === 'master-out' ? 'audio' : 'video', { direction: 'recvonly' });
    }
    this.recoveryStates.set(targetId, createRecoveryState());

    // Studio peers retain their DataChannels, but receive no foreign audio.
    if (!isListenerMode(this.sessionMode()) && this.mainStream && this.isMainOutOwner) {
      this.mainStream.getTracks().forEach((track) => {
        if (this.canSendMainTrack(targetId, track.kind)) pc.addTrack(track, this.mainStream!);
      });
    }

    pc.onicecandidate = (e) => {
      if (e.candidate) this.socket?.emit('ice-candidate', { target: targetId, candidate: e.candidate });
    };

    pc.ondatachannel = (e) => {
      this.dataChannels.set(targetId, e.channel);
      e.channel.onmessage = (msg) => {
        // F3-Fix: Peer-Frames sind untrusted – kaputte Frames verwerfen, nie werfen.
        let data: any;
        try {
          data = JSON.parse(msg.data);
        } catch {
          console.warn('[webrtc] Ungültiger DataChannel-Frame verworfen.');
          return;
        }
        if (!data || typeof data !== 'object') return;
        if (data.type === 'CLOCK_PING') {
            e.channel.send(JSON.stringify({ type: 'CLOCK_PONG', pingTime: data.timestamp, pongTime: performance.now() }));
        }
        if (data.type === 'LATENCY_PING') {
            e.channel.send(JSON.stringify({ type: 'LATENCY_PONG', timestamp: data.timestamp }));
        }
        if (data.type === 'LATENCY_PONG' && typeof data.timestamp === 'number') {
            // One-Way-Latenz für die Telemetrie (RTT/2).
            this.lastRttMs = Math.max(0, (performance.now() - data.timestamp) / 2);
        }
        this.dispatchDataMessage(data, targetId);
        // console.log('Data from', targetId, data);
      };
    };

    pc.ontrack = (e) => {
        this.applyJitterBuffer(e.receiver); // AM-E3-4
        if (e.streams[0]) this.deliverRemoteStream(e.streams[0], targetId);
    };

    // COLLAB-P0-003: ICE-/Verbindungszustand überwachen und mit Backoff
    // wiederherstellen (erster Versuch: ICE-Restart, danach Reconnect).
    pc.oniceconnectionstatechange = () => this.handlePeerConnectionState(targetId, pc);
    pc.onconnectionstatechange = () => this.handlePeerConnectionState(targetId, pc);

    this.peerConnections.set(targetId, pc);
    this.watchSetup(targetId, pc);
    return pc;
  }

  /** Meldet einen Aufbau, der weder gelingt noch scheitert, nach der Frist als Ausfall. */
  private watchSetup(targetId: string, pc: RTCPeerConnection): void {
    this.scheduleRecovery(targetId, RECOVERY_DEFAULTS.setupTimeoutMs, () => {
      if (this.peerConnections.get(targetId) === pc) this.handlePeerConnectionState(targetId, pc, RECOVERY_DEFAULTS.setupTimeoutMs);
    });
  }

  /** Genau eine Seite baut auf: der Zuhörer gegenüber dem DJ, sonst die kleinere Socket-ID (Glare-Schutz). */
  private initiatesTo(targetId: string): boolean {
    if (isListenerMode(this.sessionMode())) return true;
    if (isListenerMode(this.remoteModes.get(targetId) ?? 'member')) return false;
    const selfId = this.socket?.id ?? '';
    return !selfId || targetId >= selfId;
  }

  private closePeerConnection(targetId: string) {
    const timer = this.recoveryTimers.get(targetId);
    if (timer) { clearTimeout(timer); this.recoveryTimers.delete(targetId); }
    this.recoveryStates.delete(targetId);
    this.recoveryPlanned.delete(targetId);
    const pc = this.peerConnections.get(targetId);
    if (pc) { try { pc.close(); } catch { /* noop */ } }
    this.peerConnections.delete(targetId);
    this.dataChannels.delete(targetId);
  }

  /** Plant genau einen Recovery-Versuch je Peer (kein Timer-Duplikat). */
  private scheduleRecovery(targetId: string, delayMs: number, fn: () => void): void {
    const existing = this.recoveryTimers.get(targetId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.recoveryTimers.delete(targetId);
      try { fn(); } catch (e) { console.warn('[webrtc] Recovery fehlgeschlagen:', (e as Error).message); }
    }, Math.max(0, delayMs));
    this.recoveryTimers.set(targetId, timer);
  }

  /**
   * COLLAB-P0-003: entscheidet anhand der reinen Zustandsmaschine, ob gewartet,
   * ein ICE-Restart oder ein Reconnect nötig ist – mit Backoff und Obergrenze.
   */
  private handlePeerConnectionState(targetId: string, pc: RTCPeerConnection, setupForMs = 0): void {
    if (this.peerConnections.get(targetId) !== pc) return;
    const state = this.recoveryStates.get(targetId) ?? createRecoveryState();
    const ice = pc.iceConnectionState as IceConnectionStateLike;
    const connection = ((pc as { connectionState?: string }).connectionState ?? 'unknown') as PeerConnectionStateLike;
    // Ein Ausfall meldet sich zweimal (ICE- und Verbindungszustand); er zählt als ein Versuch.
    const healthy = isConnectionHealthy(ice, connection);
    if (!healthy && this.recoveryPlanned.has(targetId)) return;
    if (healthy) {
      const timer = this.recoveryTimers.get(targetId);
      if (timer) { clearTimeout(timer); this.recoveryTimers.delete(targetId); }
      this.recoveryPlanned.delete(targetId);
    }
    const disconnectedForMs = (state as RecoveryState & { disconnectedSince?: number }).disconnectedSince
      ? Date.now() - (state as RecoveryState & { disconnectedSince?: number }).disconnectedSince!
      : 0;
    const decision = nextRecoveryDecision(state, { ice, connection, now: Date.now(), disconnectedForMs, setupForMs });
    const nextState = decision.state as RecoveryState & { disconnectedSince?: number };
    if (ice === 'disconnected' && !nextState.disconnectedSince) nextState.disconnectedSince = Date.now();
    if (ice !== 'disconnected' && connection !== 'disconnected') delete nextState.disconnectedSince;
    this.recoveryStates.set(targetId, nextState);

    if (decision.action === 'none' || decision.action === 'gave-up') {
      if (decision.action === 'gave-up') {
        console.warn(`[webrtc] Verbindung zu ${targetId} aufgegeben (${decision.reason})`);
      }
      return;
    }
    if (decision.action === 'wait') {
      this.scheduleRecovery(targetId, decision.delayMs, () => this.handlePeerConnectionState(targetId, pc));
      return;
    }
    const action = decision.action;
    if (action === 'restart-ice' || action === 'reconnect') {
      this.recoveryPlanned.add(targetId);
      this.scheduleRecovery(targetId, decision.delayMs, () => {
        this.recoveryPlanned.delete(targetId);
        void this.recoverPeer(targetId, action);
      });
    }
  }

  /** Führt die von der Zustandsmaschine gewählte Aktion aus. */
  private async recoverPeer(targetId: string, action: 'restart-ice' | 'reconnect'): Promise<void> {
    if (action === 'restart-ice') {
      const pc = this.peerConnections.get(targetId);
      const restart = (pc as unknown as { restartIce?: () => void })?.restartIce;
      if (pc && typeof restart === 'function') {
        try { restart.call(pc); } catch { /* Kontext evtl. schon zu */ }
        this.watchSetup(targetId, pc);
        // Nur der deterministische Initiator erneuert das Offer (Glare-Schutz).
        if (this.initiatesTo(targetId)) {
          try {
            const offer = withMusicOpus(await pc.createOffer({ iceRestart: true }));
            await pc.setLocalDescription(offer);
            this.socket?.emit('offer', { target: targetId, offer });
          } catch { /* Negotiation scheitert → nächster Versuch/Backoff */ }
        }
        return;
      }
      // Kein restartIce verfügbar → wie Reconnect behandeln.
    }
    this.closePeerConnection(targetId);
    if (this.initiatesTo(targetId)) await this.connectToPeer(targetId);
  }

  public async connectToPeer(targetId: string) {
    // Im SFU-Modus keine P2P-Verbindungen aufbauen – Media läuft über die SFU.
    if (this.sfuMode && !isListenerMode(this.sessionMode())) return;
    // Kein Selbst-Anruf, keine Doppelverbindung.
    if (!targetId || targetId === this.socket?.id) return;
    if (this.peerConnections.has(targetId)) return;

    // Glare-Auflösung (simultaner Beitritt): Nur der Peer mit der lexikografisch
    // KLEINEREN Socket-ID erstellt das Offer (deterministischer Initiator).
    // Der größere Peer wartet auf das eingehende Offer und beantwortet es;
    // der DataChannel wird dort über ondatachannel übernommen.
    // MASTEROUTMAINSTREAM: der Listener ist der alleinige Initiator (der Host
    // kennt ihn nicht), deshalb die Glare-Regel hier überspringen.
    const selfId = this.socket?.id ?? '';
    if (!isListenerMode(this.sessionMode()) && selfId && targetId < selfId) return;

    const pc = this.createPeerConnection(targetId);
    if (!isListenerMode(this.sessionMode())) {
      const dc = pc.createDataChannel('plugin-sync');
      this.dataChannels.set(targetId, dc);
    }

    try {
      const offer = withMusicOpus(await pc.createOffer());
      if (isListenerMode(this.sessionMode()) && this.peerConnections.get(targetId) !== pc) return;
      await pc.setLocalDescription(offer);
      if (isListenerMode(this.sessionMode()) && this.peerConnections.get(targetId) !== pc) return;
      this.socket?.emit('offer', { target: targetId, offer });
    } catch {
      // A superseded A→B→A attempt must not close the replacement PC for A.
      if (isListenerMode(this.sessionMode()) && this.peerConnections.get(targetId) !== pc) return;
      this.closePeerConnection(targetId);
      this.reportConnectionError('Main-Verbindung konnte nicht ausgehandelt werden.');
    }
  }

  /** P0-1: Main-Out-Parameter server-validiert senden (nur MixerMONK). */
  public sendMainOutUpdate(param: string, value: number | string | boolean | null): void {
    if (!this.isMainOutOwner) return;
    this.socket?.emit('main-out-update', { param, value });
  }

  /** R17: DJ-Override. Ask/answer/return are server-authoritative; the client only sends. */
  public onTakeoverAsk(cb: (msg: any) => void): () => void {
    this.takeoverAskListeners.add(cb);
    return () => this.takeoverAskListeners.delete(cb);
  }

  public onTakeoverResult(cb: (msg: any) => void): () => void {
    this.takeoverResultListeners.add(cb);
    return () => this.takeoverResultListeners.delete(cb);
  }

  /** „Für den DJ“: Liste des Servers (useSyncExternalStore-tauglich). */
  public getHandoff = (): HandoffState => this.handoffState;
  public subscribeHandoff = (cb: () => void): (() => void) => {
    this.handoffListeners.add(cb);
    return () => { this.handoffListeners.delete(cb); };
  };
  /** Vorschlagen, entscheiden, zurückziehen – der Server prüft Halter und Delegation. */
  public requestHandoff(action: 'propose' | 'decide' | 'withdraw', payload: Record<string, unknown>, pluginId?: string): Promise<{ ok: boolean; reason?: string; entry?: HandoffEntry }> {
    return new Promise((resolve) => {
      if (!this.socket?.connected) { resolve({ ok: false, reason: 'offline' }); return; }
      const timer = setTimeout(() => resolve({ ok: false, reason: 'timeout' }), 6000);
      const proof = pluginId ? this.delegationProof(pluginId)?.generationId : undefined;
      this.socket.emit(`dj-handoff-${action}`, { ...payload, ...(proof ? { delegationGeneration: proof } : {}) }, (reply: any) => { clearTimeout(timer); resolve(reply ?? { ok: false }); });
    });
  }
  /** Stand des Pults (nur der Mixer-Halter; der Server verwirft andere). */
  public publishDeskNow(desk: { bpm: number; titles: DeskNowTitle[] }): void {
    if (this.socket?.connected) this.socket.emit('dj-handoff-desk', desk);
  }

  public requestTakeover(pluginId: string): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.connected) { reject(new Error('Studio is not connected')); return; }
      const timer = setTimeout(() => reject(new Error('Takeover request timeout')), 6000);
      this.socket.emit('plugin-takeover-request', { pluginId }, (reply: any) => { clearTimeout(timer); resolve(reply); });
    });
  }

  public answerTakeover(requestId: string, accept: boolean): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.connected) { reject(new Error('Studio is not connected')); return; }
      const timer = setTimeout(() => reject(new Error('Takeover answer timeout')), 6000);
      this.socket.emit(accept ? 'plugin-takeover-accept' : 'plugin-takeover-reject', { requestId }, (reply: any) => { clearTimeout(timer); resolve(reply); });
    });
  }

  /** Einmal mehr Bedenkzeit; die neue Frist kommt als aktualisierte Anfrage vom Server. */
  public extendTakeover(requestId: string): void {
    this.socket?.emit('plugin-takeover-extend', { requestId });
  }

  public returnTakeover(pluginId: string): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.connected) { reject(new Error('Studio is not connected')); return; }
      const timer = setTimeout(() => reject(new Error('Takeover return timeout')), 6000);
      this.socket.emit('plugin-takeover-return', { pluginId }, (reply: any) => { clearTimeout(timer); resolve(reply); });
    });
  }

  /** R16 §P3: Backend-Master-Waveform (peak/rms/clipping), keine Audioframes. */
  public onWaveformPeak(cb: (msg: any) => void): () => void {
    this.waveformPeakListeners.add(cb);
    return () => this.waveformPeakListeners.delete(cb);
  }

  /** P0-1: Listener für serverseitige Main-Out-Broadcasts. */
  public addMainOutUpdateListener(cb: (msg: any) => void): () => void {
    this.mainOutUpdateListeners.add(cb);
    return () => this.mainOutUpdateListeners.delete(cb);
  }

  /**
   * Session-Ausgänge: dieses Gerät meldet, was es ist – Nutzer ihr Format und
   * ihre Auflösung, /master-out den Ton, /visual-out Bildschirm und Stream.
   * Die Art bestimmt der Server aus dem Modus des Sockets.
   */
  public sendEndpointReport(report: Record<string, unknown>): void {
    this.endpointReport = report;
    if (this.socket?.connected) this.socket.emit('endpoint-report', report);
  }

  /** TODO K1: Watchdog-Bypass an alle Session-Nutzer melden (Server relaisiert an den ganzen Raum). */
  public sendWorkletWatchdog(info: { channel: string; reason: string }): void {
    this.socket?.emit('worklet-watchdog', info);
  }

  public onWorkletWatchdog(cb: (msg: unknown) => void): () => void {
    this.workletWatchdogListeners.add(cb);
    return () => { this.workletWatchdogListeners.delete(cb); };
  }

  /** TODO K1: Watchdog-Reset melden (Server prüft Halter/Delegation, sendet an den ganzen Raum). */
  public sendWorkletWatchdogReset(info: { channel: string; delegationGeneration?: string }): void {
    this.socket?.emit('worklet-watchdog-reset', info);
  }

  public onWorkletWatchdogReset(cb: (msg: unknown) => void): () => void {
    this.workletWatchdogResetListeners.add(cb);
    return () => { this.workletWatchdogResetListeners.delete(cb); };
  }

  /** Session-Ausgänge: dieser Main-Ausgang ist schon von einem anderen Gerät belegt (Server weist ab). */
  public onOutputBusy(cb: () => void): () => void {
    this.outputBusyListeners.add(cb);
    return () => { this.outputBusyListeners.delete(cb); };
  }

  /** Studio-Speicher: Eintrag auf dem Server setzen (JSON-Text) bzw. entfernen. */
  public sendStoreSet(key: string, value: string): void {
    this.socket?.emit('store-set', { key, value });
  }

  public sendStoreRemove(key: string): void {
    this.socket?.emit('store-remove', { key });
  }

  /** Studio-Speicher: Änderungen anderer Geräte empfangen ({ key, value | null }). */
  public onStoreUpdate(cb: (msg: any) => void): () => void {
    this.storeUpdateListeners.add(cb);
    return () => { this.storeUpdateListeners.delete(cb); };
  }

  /**
   * IDEA-2026-10-07-A-F1: Capture-Relay über die bestehende Session-Verbindung
   * (Server prüft Lock + Capture-Halter, siehe `routeCaptureRelay`).
   */
  public sendCaptureRelay(msg: unknown): void {
    this.socket?.emit('capture-relay', msg);
  }

  public onCaptureRelay(cb: (msg: unknown) => void): () => void {
    this.captureRelayListeners.add(cb);
    return () => { this.captureRelayListeners.delete(cb); };
  }

  /** Beständige Plugins: Stand des gehaltenen Plugins an den Server (nur der Halter darf schreiben). */
  private delegationRecords: Readonly<Record<string, PluginDelegation>> = {};
  private delegationListeners = new Set<() => void>();
  private delegationExecution = new Map<string, PluginDelegation>();
  public getDelegations = () => this.delegationRecords;
  public subscribeDelegations = (cb: () => void) => { this.delegationListeners.add(cb); return () => { this.delegationListeners.delete(cb); }; };
  public getPluginDelegation(pluginId: string): PluginDelegation | null { return this.delegationRecords[pluginId] ?? null; }
  private setDelegations(records: PluginDelegation[]) {
    this.delegationRecords = Object.fromEntries(records.map(record => {
      const previous = this.delegationRecords[record.pluginId];
      const unchanged = previous && previous.generationId === record.generationId && previous.delegatedBy === record.delegatedBy
        && previous.aiRole === record.aiRole && previous.issuedAt === record.issuedAt && previous.expiresAt === record.expiresAt;
      return [record.pluginId, unchanged ? previous : record];
    }));
    this.delegationListeners.forEach(cb => cb());
  }
  private delegationRequest(data: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      const socket = this.socket;
      if (!socket?.connected) { reject(new Error('Delegation requires an online server')); return; }
      const timer = setTimeout(() => reject(new Error('Delegation response timeout')), 5000);
      socket.emit('plugin-delegation-request', data, (result: any) => {
        clearTimeout(timer); resolve(result);
      });
    });
  }
  public async startPluginDelegation(pluginId: string): Promise<void> {
    const result = await this.delegationRequest({ action: 'start', pluginId });
    if (!result?.ok) throw new Error(result?.error ?? 'Delegation rejected');
    this.requestSessionResync();
  }
  public async validatePluginDelegation(record: PluginDelegation, target: string): Promise<boolean> {
    const result = await this.delegationRequest({ action: 'validate', pluginId: record.pluginId, generationId: record.generationId, target });
    return result?.ok === true;
  }
  public async revokePluginDelegation(record: PluginDelegation): Promise<void> {
    await this.delegationRequest({ action: 'revoke', pluginId: record.pluginId, generationId: record.generationId });
  }
  /** KI-Fehler: Plugin bleibt an und kommt zum Freigebenden zurück; sonst wird die Freigabe widerrufen. */
  public async handBackPluginDelegation(record: PluginDelegation): Promise<boolean> {
    const result = await this.delegationRequest({ action: 'hand-back', pluginId: record.pluginId, generationId: record.generationId });
    if (result?.ok === true) { this.requestSessionResync(); return true; }
    await this.revokePluginDelegation(record);
    return false;
  }
  public delegationProof(pluginId: string): PluginDelegation | null {
    const execution = this.delegationExecution.get(pluginId), current = this.delegationRecords[pluginId];
    // React settings effects can run after a command returns. They still need
    // the active grant. An older in-flight scope must never adopt a newer one.
    return current && (!execution || execution.generationId === current.generationId) && current.delegatedBy === this.userId
      && current.expiresAt > Date.now() ? current : null;
  }
  public async runDelegated<T>(record: PluginDelegation, run: () => Promise<T>): Promise<T> {
    this.delegationExecution.set(record.pluginId, record);
    try { return await run(); } finally {
      if (this.delegationExecution.get(record.pluginId) === record) this.delegationExecution.delete(record.pluginId);
    }
  }

  public sendPluginSettings(pluginId: string, settings: Record<string, unknown>, generation?: string | null, automatedValues?: Record<string, number>, baseRevision?: number): void {
    this.socket?.emit('plugin-settings', { pluginId, settings, delegationGeneration: generation === undefined ? this.delegationExecution.get(pluginId)?.generationId : generation,
      ...(automatedValues ? { automatedValues } : {}), ...(baseRevision !== undefined ? { baseRevision } : {}) });
  }

  /** Beständige Plugins: gespeicherte Stände anderer Halter empfangen. */
  public onPluginSettings(cb: (msg: any, answer?: 'ack' | 'rejected' | 'offline') => void): () => void {
    this.pluginSettingsListeners.add(cb);
    return () => { this.pluginSettingsListeners.delete(cb); };
  }

  /** Session-Ausgänge: Liste aller Geräte der Session empfangen (sofort die letzte bekannte). */
  public onSessionEndpoints(cb: (msg: any) => void): () => void {
    this.sessionEndpointsListeners.add(cb);
    if (this.lastSessionEndpoints) cb(this.lastSessionEndpoints);
    return () => { this.sessionEndpointsListeners.delete(cb); };
  }

  /** COLLAB-P1-004: aktive Plugin-Navigation an die Session melden. */
  public sendSessionNav(pluginId: string): void {
    this.socket?.emit('session-nav', { pluginId });
  }

  /** COLLAB-P1-004: aktive Plugin-Navigation anderer User empfangen. */
  public addSessionNavListener(cb: (msg: any) => void): () => void {
    this.sessionNavListeners.add(cb);
    return () => this.sessionNavListeners.delete(cb);
  }

  public sendToAllPeers(data: WebRTCMessage) {
    // COLLAB-P0-001: jede State-Änderung bekommt eine Event-ID + monotone
    // Sequenz. Der Server verwirft damit Duplikate und verspätete Events
    // deterministisch (Reconnect/Doppel-Sendung) statt sie zu relaisieren.
    const sequence = ++this.stateSequence;
    const envelope = {
      ...(data as unknown as Record<string, unknown>),
      eventId: `${this.sessionUserId}:${Date.now().toString(36)}:${sequence.toString(36)}`,
      sequence,
    } as unknown as WebRTCMessage;
    // COLLAB-P0-005: Plugin-Zustandswechsel tragen die Revision mit, auf der sie
    // aufbauen. Der Server vergleicht sie mit dem Stand DIESES Plugins; passt sie
    // nicht, lehnt er ab und schickt den kanonischen Stand zurück (Resync), statt
    // einen fremden Stand still zu überschreiben. Die Basis ist bewusst NICHT die
    // zuletzt gesehene Revision allein, sondern zählt eigene, noch unbestätigte
    // Schreibvorgänge mit — sonst würde ein zweiter schneller Klick am selben
    // Plugin an der eigenen, noch nicht bestätigten Änderung scheitern (siehe
    // pluginRevisionTracker).
    if (this.isPluginStateEnvelope(envelope)) {
      const pluginId = (envelope as { pluginId: string }).pluginId;
      (envelope as { baseRevision?: number }).baseRevision = this.pluginRevisions.beginLocalWrite(pluginId);
      this.pendingPluginStateSends.set(pluginId, {
        payload: { ...(envelope as unknown as Record<string, unknown>) },
        attempts: 0,
      });
    }
    const delegation = this.isPluginStateEnvelope(envelope) ? this.delegationExecution.get((envelope as any).pluginId) : null;
    if (delegation) (envelope as any).delegationGeneration = delegation.generationId;
    // Im SFU-Modus läuft der State-Sync ausschließlich über das Socket-Relay
    // (keine DataChannels) – Session-/Plugin-State bleibt damit identisch.
    if (!this.sfuMode && !delegation) {
      this.dataChannels.forEach(channel => {
        if (channel.readyState === 'open') {
          channel.send(JSON.stringify(envelope));
        }
      });
    }
    // Socket.io-Fallback: State-Sync funktioniert auch ohne offene DataChannels.
    this.socket?.emit('plugin-state', envelope);
  }

  /** true, wenn der Envelope ein Plugin-Zustandswechsel ist (COLLAB-P0-005). */
  private isPluginStateEnvelope(data: unknown): boolean {
    if (!data || typeof data !== 'object') return false;
    const msg = data as { type?: unknown; pluginId?: unknown };
    return msg.type === 'PLUGIN_STATE_UPDATE' && typeof msg.pluginId === 'string' && msg.pluginId.length > 0;
  }

  /**
   * COLLAB-P0-005: Plugin-Revisionsgedächtnis verwerfen. Bei Sessionwechsel,
   * vollem Raum und Disconnect — sonst würde die Basis aus der alten Session in
   * die neue wandern und dort jeden ersten Send ablehnen.
   */
  private resetPluginRevisions(): void {
    this.pluginRevisions.reset();
    this.pendingPluginStateSends.clear();
  }

  /**
   * COLLAB-P0-005: lernt die Revisionen aller Plugins aus einem Session-Snapshot.
   * Der Server liefert `modules` als `{ [pluginId]: { state, revision, updatedBy } }`
   * — genau die Zahl, gegen die er als Basis vergleicht.
   */
  private observeSessionStateRevisions(data: unknown): void {
    const modules = (data as { modules?: unknown } | null)?.modules;
    if (!modules || typeof modules !== 'object') return;
    for (const [pluginId, entry] of Object.entries(modules as Record<string, unknown>)) {
      const revision = (entry as { revision?: unknown } | null)?.revision;
      if (typeof revision === 'number') this.pluginRevisions.observe(pluginId, revision);
    }
  }

  /**
   * COLLAB-P0-005: Reaktion auf eine Server-Ablehnung (`stale-base-revision`,
   * etc.). Der kanonische Stand aus dem Payload wird übernommen; genau EINE
   * Wiederholung geht mit der frischen Basis raus, danach wird aufgegeben.
   *
   * Die Wiederholung läuft bewusst nur über den Socket: abgelehnt hat der
   * serverautoritative Pfad, und ein zweiter Weg (DataChannel) würde denselben
   * Zustand ein zweites Mal anwenden.
   */
  private handlePluginStateRejected(data: unknown): void {
    if (!data || typeof data !== 'object') return;
    const msg = data as { pluginId?: unknown; revision?: unknown };
    const pluginId = typeof msg.pluginId === 'string' ? msg.pluginId : '';
    if (!pluginId) return;
    const canonical = typeof msg.revision === 'number' ? msg.revision : 0;
    const decision = this.pluginRevisions.rejectLocalWrite(pluginId, canonical);
    const pending = this.pendingPluginStateSends.get(pluginId);
    if (decision.action !== 'retry' || !pending) {
      this.pendingPluginStateSends.delete(pluginId);
      return;
    }
    // Frische Basis registrieren, damit der wiederholte Send als "in Flug"
    // zählt und die nächste Basis nicht wieder auf dem alten Stand steht.
    const baseRevision = this.pluginRevisions.beginLocalWrite(pluginId);
    const retryPayload = {
      ...pending.payload,
      baseRevision,
      eventId: `${pluginId}:retry:${pending.attempts + 1}`,
    };
    this.pendingPluginStateSends.set(pluginId, { payload: retryPayload, attempts: pending.attempts + 1 });
    this.socket?.emit('plugin-state', retryPayload);
  }

  /** COLLAB-P0-001: vollständigen autoritativen Zustand neu anfordern (Resync). */
  /** Native socket creation stays in the platform transport adapter. */
  public createBackendMainSocket(url: string): WebSocket { return openBrowserWebSocket(url); }

  public requestBackendMainTicket(role: 'contributor' | 'pa' | 'monitor', plugin?: string, delegation?: Pick<PluginDelegation, 'pluginId' | 'generationId'> | null): Promise<{ticket:string;session:string;role:'contributor'|'pa'|'monitor';plugin?:string}> {
    return new Promise((resolve, reject) => {
      if (!this.socket?.connected) { reject(new Error('Studio is not connected')); return; }
      const timer = setTimeout(() => reject(new Error('Main ticket timeout')), 5000);
      this.socket.emit('backend-main-ticket', {role, ...(plugin ? {plugin} : {}), ...(delegation ? {delegation} : {})}, (reply: any) => {
        clearTimeout(timer);
        if (!reply?.ok || typeof reply.ticket !== 'string' || typeof reply.session !== 'string') reject(new Error('Main transport access denied'));
        else resolve(reply);
      });
    });
  }

  public requestSessionResync(): void {
    this.socket?.emit('resync-session');
  }

  public sendPluginLock(pluginId: string): void {
    this.socket?.emit('plugin-lock', { pluginId });
  }

  public sendPluginUnlock(pluginId: string): void {
    this.socket?.emit('plugin-unlock', { pluginId });
  }

  /**
   * COLLAB-P0-004 Teil 2: Halter gezielt an einen anderen Session-Nutzer uebergeben.
   * Die Autoritaet bleibt beim Server - hier wird nur beantragt; der neue Zustand
   * kommt ueber das `plugin-lock`-Broadcast zurueck.
   */
  public sendPluginLockTransfer(pluginId: string, toUserId: string): void {
    this.socket?.emit('plugin-lock-transfer', { pluginId, toUserId });
  }

  /** J4 „Automation übernehmen“ (nur Halter; Server prüft). */
  public sendCaptureAutomationCommit(req: { pluginId: string; path: string; fromStep: number; toStep: number; bpm: number }): void {
    this.socket?.emit('capture-automation-commit', req);
  }

  public onCaptureAutomationLane(cb: (msg: any) => void): () => void {
    this.captureLaneListeners.add(cb);
    return () => { this.captureLaneListeners.delete(cb); };
  }

  public onCaptureAutomationRejected(cb: (msg: any) => void): () => void {
    this.captureRejectedListeners.add(cb);
    return () => { this.captureRejectedListeners.delete(cb); };
  }

  /** Sendet Undo-Anfrage für ein Plugin an den Server. */
  public sendPluginUndo(pluginId: string): void {
    this.socket?.emit('plugin-undo', { pluginId, delegationGeneration: this.delegationProof(pluginId)?.generationId });
  }

  /** H4: Beginn/Ende einer Zieh-Geste – der Server fasst sie zu genau einem Undo-Schritt zusammen. */
  public sendPluginUndoGesture(pluginId: string, phase: 'begin' | 'end'): void {
    this.socket?.emit('plugin-undo-gesture', { pluginId, phase, delegationGeneration: this.delegationProof(pluginId)?.generationId });
  }

  /** Sendet Redo-Anfrage für ein Plugin an den Server. */
  public sendPluginRedo(pluginId: string): void {
    this.socket?.emit('plugin-redo', { pluginId, delegationGeneration: this.delegationProof(pluginId)?.generationId });
  }

  /** Paket H: Verlaufsstand (Anzahl, nächste Schritte) je Plugin vom Server. */
  public onPluginUndoState(cb: (msg: any) => void): () => void {
    this.pluginUndoStateListeners.add(cb);
    return () => { this.pluginUndoStateListeners.delete(cb); };
  }

  public onPluginLock(cb: (msg: any) => void): () => void {
    this.pluginLockListeners.add(cb);
    return () => { this.pluginLockListeners.delete(cb); };
  }

  public onPluginUnlock(cb: (msg: any) => void): () => void {
    this.pluginUnlockListeners.add(cb);
    return () => { this.pluginUnlockListeners.delete(cb); };
  }

  // ARCH-#1: Server hat den optimistischen Lock abgelehnt (Plugin von
  // anderem User gesperrt) — Client muss seinen lokalen Lock rollbacken.
  public onPluginLockDenied(cb: (msg: any) => void): () => void {
    this.pluginLockDeniedListeners.add(cb);
    return () => { this.pluginLockDeniedListeners.delete(cb); };
  }

  public onPluginLocksSync(cb: (msg: any) => void): () => void {
    this.pluginLocksSyncListeners.add(cb);
    return () => { this.pluginLocksSyncListeners.delete(cb); };
  }

  /** COLLAB-P0-001: vollständiger Session-Snapshot vom Server (Join/Reconnect/Resync). */
  public onSessionState(cb: (snapshot: any) => void): () => void {
    this.sessionStateListeners.add(cb);
    return () => { this.sessionStateListeners.delete(cb); };
  }

  /** COLLAB-P0-001: Server hat ein State-Event deterministisch verworfen. */
  public onPluginStateRejected(cb: (msg: any) => void): () => void {
    this.pluginStateRejectedListeners.add(cb);
    return () => { this.pluginStateRejectedListeners.delete(cb); };
  }

  public sendMonitorSignal(signal: Omit<PrivateMonitorSignal, 'senderUserId'>): void {
    this.socket?.emit('monitor-signal', signal);
  }
  public addMonitorSignalListener(listener: (signal: PrivateMonitorSignal) => void): () => void {
    this.monitorSignalListeners.add(listener);
    return () => { this.monitorSignalListeners.delete(listener); };
  }

  public sendData(data: any) {
    const t = data?.type as string | undefined;
    // Latenz-/Clock-Pings müssen sofort durch (Messung), alles andere wird
    // gebündelt (letzter Wert je type gewinnt) und einmal pro Frame geflusht.
    if (t === 'CLOCK_PING' || t === 'CLOCK_PONG' || t === 'LATENCY_PING' || t === 'LATENCY_PONG') {
      this.sendToAllPeers(data as WebRTCMessage);
      return;
    }
    this.pendingState.set(t ?? 'state', data);
    if (this.flushTimer == null) {
      this.flushTimer = setTimeout(() => this.flushPendingState(), this.STATE_FLUSH_MS);
    }
  }

  /** Read-only, explicitly polled diagnostics. No timers or audio-thread work. */
  public async getLiveAuditSnapshot() {
    const { sanitizeRtpStats } = await import('./liveSessionAudit');
    const peers = await Promise.all([...this.peerConnections].map(async ([peerId, pc]) => {
      try {
        return { peerId, userId: this.sessionMembers.find(m => m.socketId === peerId)?.userId ?? null,
          mode: this.remoteModes.get(peerId) ?? null, rows: sanitizeRtpStats(await pc.getStats()), error: null };
      } catch {
        return { peerId, userId: null, mode: null, rows: [], error: 'getStats failed or peer closed' };
      }
    }));
    return { userId: this.userId, mainOutOwnerId: this.mainOutOwnerId, mode: this.sessionMode(), peers };
  }

  /** Diagnose-/Test-API: Zustand aller Peer-Verbindungen (E2E-Assertions). */
  public getPeerConnectionStates(): Record<string, { signaling: string; ice: string; datachannel: string }> {
    const out: Record<string, { signaling: string; ice: string; datachannel: string }> = {};
    this.peerConnections.forEach((pc, id) => {
      out[id] = {
        signaling: pc.signalingState,
        ice: pc.iceConnectionState,
        datachannel: this.dataChannels.get(id)?.readyState ?? 'none',
      };
    });
    return out;
  }

  private flushPendingState() {
    this.flushTimer = null;
    if (this.pendingState.size === 0) return;
    const batch = Array.from(this.pendingState.values());
    this.pendingState.clear();
    for (const data of batch) {
      this.sendToAllPeers(data as WebRTCMessage);
    }
  }
}

export const webRTCManager = new WebRTCManager();

// Test-/Diagnose-Hook (nur DEV): erlaubt E2E-Assertions auf den echten
// WebRTC-Zustand (Signaling/ICE/DataChannel) ohne Produktions-API-Fläche.
if (typeof import.meta !== 'undefined' && (import.meta as any).env?.DEV) {
  (globalThis as any).__webRTCManager = webRTCManager;
}

// Production diagnostics require an explicit URL opt-in; expose no control methods.
if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('liveAudit') === '1') {
  Object.defineProperty(window, '__audioMonastryLiveAudit', { configurable: true,
    value: Object.freeze({ snapshot: () => webRTCManager.getLiveAuditSnapshot() }) });
}
