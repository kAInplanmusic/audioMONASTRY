/**
 * Routen des Pod-Renderers (V3, Betreiber 2026-12-16)
 * ====================================================
 * `GET  /api/visual/pod/status`        – Zustand (konfiguriert? läuft? Fehler?)
 * `POST /api/visual/pod/start`         – Pod-Sitzung starten, Strom nach /visual-out übernehmen
 * `POST /api/visual/pod/stop`          – Pod-Sitzung beenden
 * `POST /api/visual/pod/features`      – Feature-Set aus dem Main-Mix (30–60 Hz, ohne Stau)
 * `POST /api/visual/pod/control/:kind` – effects | look | phase | track (nur Trackdaten: Künstler, Titel, Tonart, Logo)
 * `POST /api/visual/track-beats`       – Schläge/Takt-Einsen eines Bibliothekstitels von der Rolle `ears` (`server/trackBeats.ts`)
 *
 * Auth wie die übrigen Visual-Routen (Studio-Token per Header/Cookie). Der Pod-Token
 * verlässt den Server nie. Ein nicht verdrahteter Pod antwortet mit `ok:false`
 * (HTTP 200 bzw. 503), damit der Browser-Renderer als Fallback weiterläuft.
 */
import express from 'express';
import type { VisPodBridge } from '../visPodBridge.ts';
import type { TrackBeatsResult } from '../trackBeats.ts';
import { PHASE_IDS } from '../../src/core/visual/visPhases';

export interface VisPodRoutesDeps {
  bridge: VisPodBridge;
  tokenFromRequest: (req: express.Request) => string;
  safeTokenEqual: (a: string, b: string) => boolean;
  /** Login im Browser: die /api-Auth hat die Signatur der Session bereits geprüft. */
  hasSignedSession?: (req: express.Request) => boolean;
  studioAccessToken: string;
  studioAuthOpen: boolean;
  /** Aktueller mixerMONK-Halter laut serverautoritativem Lock (null = frei). */
  mixerHolder: () => string | null;
  /** Session-State der Pod-Bedienung (serverseitig, nicht auf dem Gerät). */
  loadControls?: () => VisPodControls;
  saveControls?: (controls: VisPodControls, userId: string) => void;
  /** Schläge eines Titels; fehlt die Rolle, antwortet sie mit `ok:false` und der Client bleibt bei seinem Raster. */
  trackBeats?: (url: string) => Promise<TrackBeatsResult>;
}

/** Nur Text und Logo-URL; alles andere wird verworfen. Der Pod prüft nochmals (`validate_track`). */
export function sanitizeVisTrack(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const [key, limit] of [['artist', 120], ['title', 120], ['key', 12]] as const) {
    const v = src[key];
    if (typeof v !== 'string') continue;
    const cleaned = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, limit);
    if (cleaned) out[key] = cleaned;
  }
  const logo = src.logoSrc;
  if (typeof logo === 'string' && (logo.startsWith('https://') || logo.startsWith('data:image/'))) out.logoSrc = logo;
  return Object.keys(out).length ? out : null;
}

export interface VisPodControls {
  effects: 'auto' | 'off';
  phase: string | null;
}

export const VIS_POD_CONTROLS_STORE_KEY = 'visual.pod.controls';
export const DEFAULT_VIS_POD_CONTROLS: VisPodControls = { effects: 'auto', phase: null };

/** Kollaborations-UserId des Aufrufers (gleiche Regel wie dropMONK: Header `x-session-id`). */
function requesterOf(req: express.Request): string {
  return String((req.headers as Record<string, unknown> | undefined)?.['x-session-id'] ?? '').trim();
}

export function registerVisPodRoutes(app: express.Express, deps: VisPodRoutesDeps): void {
  const { bridge } = deps;
  const json = express.json({ limit: '256kb' });

  const authed = (req: express.Request, res: express.Response): boolean => {
    if (deps.studioAuthOpen) return true;
    const token = deps.tokenFromRequest(req);
    if (!token || !(deps.safeTokenEqual(token, deps.studioAccessToken) || deps.hasSignedSession?.(req))) {
      res.status(401).json({ error: 'STUDIO_TOKEN_REQUIRED' });
      return false;
    }
    return true;
  };

  /** Mutationen nur für den aktuellen mixerMONK-Halter (wie der Visuals-Schalter). */
  const holder = (req: express.Request, res: express.Response): string | null => {
    if (!authed(req, res)) return null;
    const requester = requesterOf(req);
    const owner = deps.mixerHolder();
    if (!requester || !owner || owner !== requester) {
      res.status(403).json({ ok: false, reason: 'VIS_NOT_MIXER_HOLDER' });
      return null;
    }
    return requester;
  };
  const controls = (): VisPodControls => deps.loadControls?.() ?? DEFAULT_VIS_POD_CONTROLS;

  app.get('/api/visual/pod/status', (req, res) => {
    if (!authed(req, res)) return;
    res.setHeader('Cache-Control', 'no-store');
    const requester = requesterOf(req);
    res.json({ ok: true, ...bridge.status(), controls: controls(), isHolder: Boolean(requester) && deps.mixerHolder() === requester });
  });

  app.post('/api/visual/pod/start', json, async (req, res) => {
    if (!holder(req, res)) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    // Gespeicherte Bedienung (Session-State) beim Start mitgeben.
    const saved = controls();
    const track = sanitizeVisTrack(body.track);
    const result = await bridge.start({ effects: saved.effects, ...body, track });
    if (result.ok && saved.phase) await bridge.control('phase', { phase: saved.phase });
    res.status(result.ok ? 200 : 503).json(result);
  });

  app.post('/api/visual/pod/stop', async (req, res) => {
    if (!holder(req, res)) return;
    const result = await bridge.stop();
    res.status(200).json(result);
  });

  app.post('/api/visual/track-beats', json, async (req, res) => {
    if (!holder(req, res)) return;
    const url = (req.body as Record<string, unknown> | undefined)?.url;
    if (typeof url !== 'string' || !url || url.length > 2048) return res.status(400).json({ ok: false, reason: 'TRACK_URL' });
    res.json(deps.trackBeats ? await deps.trackBeats(url) : { ok: false, reason: 'EARS_NOT_AVAILABLE' });
  });

  app.post('/api/visual/pod/features', json, (req, res) => {
    if (!holder(req, res)) return;
    const outcome = bridge.pushFeatures(req.body);
    res.status(outcome === 'invalid' ? 400 : 202).json({ ok: outcome === 'sent', outcome });
  });

  app.post('/api/visual/pod/control/:kind', json, async (req, res) => {
    const userId = holder(req, res);
    if (!userId) return;
    const kind = String(req.params.kind);
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if (kind === 'phase' && !PHASE_IDS.includes(String(raw.phase))) return res.status(400).json({ ok: false, reason: 'VIS_PHASE_UNKNOWN' });
    if (kind === 'effects' && raw.effects !== 'auto' && raw.effects !== 'off') return res.status(400).json({ ok: false, reason: 'VIS_EFFECTS_MODE' });
    // Trackdaten: nur Text; der Pod bekommt eine bereinigte Fassung (leer = Track beendet).
    const payload = kind === 'track' ? (sanitizeVisTrack(raw) ?? {}) : req.body;
    const result = await bridge.control(kind, payload);
    if ((result.ok || (!result.ok && result.reason === 'VIS_POD_NOT_RUNNING')) && deps.saveControls) {
      const body = req.body as Record<string, unknown>;
      const next = { ...controls() };
      if (kind === 'effects' && (body.effects === 'auto' || body.effects === 'off')) next.effects = body.effects;
      if (kind === 'phase' && typeof body.phase === 'string') next.phase = body.phase;
      deps.saveControls(next, userId);
    }
    if (!result.ok && result.reason === 'VIS_POD_NOT_RUNNING') return res.status(200).json({ ok: true, stored: true, forwarded: false, controls: controls() });
    const status = result.ok ? 200 : result.reason === 'VIS_CONTROL_UNKNOWN' || result.reason === 'VIS_CONTROL_BODY' ? 400 : 503;
    res.status(status).json({ ...result, controls: controls() });
  });
}
