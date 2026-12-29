/**
 * audioMONASTRY · Client des Pod-Renderers (V3, Betreiber 2026-12-16)
 * ===================================================================
 * Spricht ausschließlich mit der eigenen App (`/api/visual/pod/*`), nie mit dem Pod
 * oder Vast; der Pod-Token bleibt serverseitig. Ist der Pod nicht verdrahtet oder nicht
 * bereit, liefert `start` `false` und der Browser-Renderer bleibt der Fallback.
 *
 * Feature-Sender: liest die bereits vorhandenen Analyser-Werte (VisualFeatureBus im
 * RAF-Takt der Overlay-Schleife), drosselt auf 30 Hz und sendet nie zwei Sets parallel –
 * kein zusätzlicher Code auf dem Audio-Thread, keine Warteschlange.
 */
import type { AudioFeatures } from '../core/visual/types';
import type { VisualLook } from '../core/visual/visAgent';
import { MIN_CUT_MS } from '../core/visual/visDirection';
import { timeSignatureParts } from '../core/audio/live/V2Metronome';
import { sessionIdentityHeaders } from '../core/session/sessionIdentity';

export interface VisPodControls { effects: 'auto' | 'off'; phase: string | null }
export interface VisPodStatus { configured: boolean; state: string; isHolder: boolean; controls: VisPodControls }

/**
 * Schlag- und Taktposition (0..<1) aus der vorhandenen Transport-Uhr
 * (`audioEngine.getTransportTempoNow()`: `segmentSeconds` beginnt auf einer Takt-Eins).
 */
export function transportPhases(tempo: { bpm: number; timeSig?: unknown; segmentSeconds: number }): { beatPhase: number; barPhase: number } | null {
  const { bpm, segmentSeconds } = tempo;
  if (!Number.isFinite(bpm) || bpm <= 0 || !Number.isFinite(segmentSeconds) || segmentSeconds < 0) return null;
  // BPM zählt Viertel; Taktlänge in Vierteln aus der Projekt-Taktart (6/8 = 3 Viertel).
  const parts = timeSignatureParts(tempo.timeSig);
  const beatsPerBar = (parts.numerator * 4) / parts.denominator;
  const beats = (segmentSeconds * bpm) / 60;
  const frac = (x: number) => x - Math.floor(x);
  return { beatPhase: frac(beats), barPhase: frac(beats / beatsPerBar) };
}

export type VisPodMode = 'pod' | 'browser';
export const VIS_FEATURE_HZ = 30;

export interface VisPodClientOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  featureHz?: number;
  /** Der Pod ist mitten in der Show ausgefallen; ab jetzt zeichnet der Browser. */
  onLost?: () => void;
}

export interface VisPodClient {
  /** true = Pod liefert /visual-out; false = Browser-Fallback. Wirft nie. Mit Clips kann das eine Minute dauern. */
  start(config?: Record<string, unknown>): Promise<boolean>;
  stop(): Promise<void>;
  /** Server-Zustand inkl. gespeicherter Bedienung; null bei Fehler. */
  status(): Promise<VisPodStatus | null>;

  /** V8: Trackwechsel (Künstler, Titel, Tonart) an den Pod – nur Daten; ohne aktiven Pod ein No-op. */
  setTrack(track: { artist?: string; title?: string; key?: string; logoSrc?: string } | null): Promise<void>;
  /**
   * Look der Regie an den Pod; `null` = Regie aus, der Pod führt wieder selbst. Gesendet wird nur, was sich geändert hat,
   * einer nach dem anderen (der jüngste Stand gewinnt); ohne aktiven Pod gemerkt und nach dem Start nachgereicht.
   * `cut` verlangt zusätzlich einen Szenenwechsel (Abschnittswechsel, Textwunsch).
   */
  setLook(look: VisualLook | null, cut?: boolean): void;
  /** Aus der Render-Schleife aufrufen; sendet höchstens mit `featureHz`. */
  pushFeatures(features: AudioFeatures, extra?: { beatPhase?: number; barPhase?: number }): boolean;
  readonly active: boolean;
  /** Bank-Clips der laufenden Pod-Sitzung (IDs), für die Namensnennung. */
  readonly clips: readonly string[];
}

/** So lange steht der Schnittbefehl an, bevor wieder die normale Standzeit gilt. */
const CUT_HOLD_MS = 400;
/** Wie in der Vorschau: ein 6-s-Clip läuft ohne Musikanlass einmal durch. */
const MIN_SCENE_S = 6;
/** Standzeit des Pods ohne Regie (`SHOW_DEFAULTS.maxSceneS`). */
const FREE_SCENE_S = 30;

export function createVisPodClient(options: VisPodClientOptions = {}): VisPodClient {
  const fetchImpl = options.fetchImpl ?? (typeof fetch !== 'undefined' ? fetch.bind(globalThis) : null);
  const now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const minInterval = 1000 / Math.min(60, Math.max(1, options.featureHz ?? VIS_FEATURE_HZ));
  let active = false;
  let starting = false;
  let clips: readonly string[] = [];
  /** Offene Feature-POSTs; mehrere, damit die Umlaufzeit den Takt nicht bremst. */
  let inFlight = 0;
  let lastSent = -Infinity;
  let generation = 0;

  const post = async (path: string, body?: unknown): Promise<Response | null> => {
    if (!fetchImpl) return null;
    try {
      return await fetchImpl(path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { ...sessionIdentityHeaders(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      return null;
    }
  };

  // Regie-Look: gewünschter Stand, zuletzt gesendete Teile. `undefined` = die Regie lief nie, dann bleibt der Pod unberührt.
  let wanted: VisualLook | null | undefined;
  let sent: Record<string, string> = {};
  let sending = false;
  let cutWanted = false;
  let cutting = false;
  const flushLook = async (): Promise<void> => {
    if (sending) return;
    sending = true;
    try {
      while (active && wanted !== undefined) {
        const gen = generation;
        if (cutWanted) { cutWanted = false; cutting = true; }
        // Der Pod kennt keinen Schnittbefehl: kurz auf die Mindeststandzeit begrenzen, danach gilt wieder die normale.
        // Eine Szene, die noch keine 2 s steht, bleibt stehen.
        const cut = cutting && wanted !== null;
        const parts: Record<string, unknown> = wanted
          ? { look: { presetId: wanted.presetId, show: { minDwellS: wanted.minDwellS, fadeS: wanted.fadeS, maxSceneS: cut ? MIN_CUT_MS / 1000 : Math.max(wanted.minDwellS, MIN_SCENE_S), quantize: cut ? 'off' : 'bar' } }, effects: { effects: wanted.effects } }
          : { look: { presetId: null, show: { maxSceneS: FREE_SCENE_S } }, effects: { effects: 'auto', transient: true } };
        if (wanted?.effects === 'off' || wanted?.effects === 'auto') parts.effects = { effects: wanted.effects, transient: true };
        const next = Object.entries(parts).find(([kind, body]) => sent[kind] !== JSON.stringify(body));
        if (!next) {
          if (!cutting) return;
          await new Promise((resolve) => { setTimeout(resolve, CUT_HOLD_MS); });
          cutting = false;
          continue;
        }
        const res = await post(`/api/visual/pod/control/${next[0]}`, next[1]);
        if (gen !== generation) continue;
        if (!res?.ok) {
          if (!cutting) return; // nächste Änderung versucht es wieder
          cutting = false; // nie in der kurzen Standzeit hängen bleiben
          continue;
        }
        sent[next[0]] = JSON.stringify(next[1]);
      }
    } finally { sending = false; }
  };

  return {
    get active() { return active; },
    get clips() { return clips; },
    setLook(look, cut = false) {
      if (look === null && wanted === undefined) return;
      if (cut && look && active) cutWanted = true;
      else if (look === wanted) return;
      wanted = look;
      void flushLook();
    },
    async start(config = {}) {
      const gen = ++generation;
      starting = true;
      const res = await post('/api/visual/pod/start', config);
      const ok = Boolean(res?.ok);
      const reply = ok ? (await res?.json().catch(() => null)) as { clips?: unknown } | null : null;
      // Ein inzwischen erfolgtes stop() gewinnt.
      if (gen !== generation) return false;
      starting = false;
      active = ok;
      clips = Array.isArray(reply?.clips) ? reply.clips.filter((id): id is string => typeof id === 'string') : [];
      sent = {};
      cutWanted = false;
      cutting = false;
      if (ok) void flushLook();
      return ok;
    },
    async stop() {
      generation += 1;
      // Auch ein noch laufender Start wird abgebrochen, sonst rendert der Pod nach dem Schließen weiter.
      const wasActive = active || starting;
      active = false;
      starting = false;
      if (wasActive) await post('/api/visual/pod/stop');
    },
    async setTrack(track) {
      if (!active) return;
      await post('/api/visual/pod/control/track', track ?? {});
    },
    async status() {
      if (!fetchImpl) return null;
      try {
        const res = await fetchImpl('/api/visual/pod/status', { credentials: 'same-origin', headers: sessionIdentityHeaders() });
        if (!res.ok) return null;
        return (await res.json()) as VisPodStatus;
      } catch {
        return null;
      }
    },
    pushFeatures(features, extra) {
      if (!active || inFlight >= 4) return false;
      const at = now();
      if (at - lastSent < minInterval) return false;
      lastSent = at;
      inFlight += 1;
      const payload = {
        bass: features.bass, mid: features.mid, treble: features.treble,
        rms: features.rms, onset: features.onset, energy: features.energy, bpm: features.bpm,
        ...(features.melodyStrength !== undefined ? {
          melodyPitch: features.melodyPitch, melodyStrength: features.melodyStrength,
          melodyOnset: features.melodyOnset, melodyContour: features.melodyContour, chroma: features.chroma,
        } : {}),
        ...(extra ?? {}),
      };
      const gen = generation;
      void post('/api/visual/pod/features', payload)
        // `inactive` = der Server hat den Pod-Strom verloren. Netzfehler und volle Leitung zählen nicht.
        .then(async (res) => {
          const reply = res?.ok ? (await res.json()) as { outcome?: string } : null;
          if (reply?.outcome !== 'inactive' || gen !== generation || !active) return;
          active = false;
          options.onLost?.();
        })
        .catch(() => { /* unlesbare Antwort: nächstes Set entscheidet */ })
        .finally(() => { inFlight -= 1; });
      return true;
    },
  };
}
