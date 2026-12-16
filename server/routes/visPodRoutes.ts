/**
 * Routen des Pod-Renderers (V3, Betreiber 2026-12-16)
 * ====================================================
 * `GET  /api/visual/pod/status`        – Zustand (konfiguriert? läuft? Fehler?)
 * `POST /api/visual/pod/start`         – Pod-Sitzung starten, Strom nach /visual-out übernehmen
 * `POST /api/visual/pod/stop`          – Pod-Sitzung beenden
 * `POST /api/visual/pod/features`      – Feature-Set aus dem Main-Mix (30–60 Hz, ohne Stau)
 * `POST /api/visual/pod/control/:kind` – effects | look | phase
 *
 * Auth wie die übrigen Visual-Routen (Studio-Token per Header/Cookie). Der Pod-Token
 * verlässt den Server nie. Ein nicht verdrahteter Pod antwortet mit `ok:false`
 * (HTTP 200 bzw. 503), damit der Browser-Renderer als Fallback weiterläuft.
 */
import express from 'express';
import type { VisPodBridge } from '../visPodBridge.ts';

export interface VisPodRoutesDeps {
  bridge: VisPodBridge;
  tokenFromRequest: (req: express.Request) => string;
  safeTokenEqual: (a: string, b: string) => boolean;
  studioAccessToken: string;
  studioAuthOpen: boolean;
}

export function registerVisPodRoutes(app: express.Express, deps: VisPodRoutesDeps): void {
  const { bridge } = deps;
  const json = express.json({ limit: '256kb' });

  const authed = (req: express.Request, res: express.Response): boolean => {
    if (deps.studioAuthOpen) return true;
    const token = deps.tokenFromRequest(req);
    if (!token || !deps.safeTokenEqual(token, deps.studioAccessToken)) {
      res.status(401).json({ error: 'STUDIO_TOKEN_REQUIRED' });
      return false;
    }
    return true;
  };

  app.get('/api/visual/pod/status', (req, res) => {
    if (!authed(req, res)) return;
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, ...bridge.status() });
  });

  app.post('/api/visual/pod/start', json, async (req, res) => {
    if (!authed(req, res)) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const result = await bridge.start(body);
    res.status(result.ok ? 200 : 503).json(result);
  });

  app.post('/api/visual/pod/stop', async (req, res) => {
    if (!authed(req, res)) return;
    const result = await bridge.stop();
    res.status(200).json(result);
  });

  app.post('/api/visual/pod/features', json, (req, res) => {
    if (!authed(req, res)) return;
    const outcome = bridge.pushFeatures(req.body);
    res.status(outcome === 'invalid' ? 400 : 202).json({ ok: outcome === 'sent', outcome });
  });

  app.post('/api/visual/pod/control/:kind', json, async (req, res) => {
    if (!authed(req, res)) return;
    const result = await bridge.control(String(req.params.kind), req.body);
    const status = result.ok ? 200 : result.reason === 'VIS_CONTROL_UNKNOWN' || result.reason === 'VIS_CONTROL_BODY' ? 400 : 503;
    res.status(status).json(result);
  });
}
