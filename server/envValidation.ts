/**
 * audioMONASTRY · Runtime ENV-Validierung
 * ========================================
 * Validiert beim Start, dass alle Pflicht-ENV-Variablen gesetzt sind
 * und die Werte plausibel sind. Fehlgeschlagene Validierung -> fail-fast.
 */
type EnvValidator = (value: string) => { ok: boolean; message?: string };

interface EnvSpec {
  key: string;
  required: boolean;
  validator?: EnvValidator;
  description?: string;
}

const specs: EnvSpec[] = [
  // === Zugangsschutz (PFLICHT) ===
  { key: 'STUDIO_ACCESS_TOKEN', required: true, validator: (v) => v.length >= 32 ? { ok: true } : { ok: false, message: 'muss mindestens 32 Zeichen lang sein' }, description: 'Studio-Zugangstoken (min. 32 Zeichen)' },
  { key: 'SESSION_SECRET', required: true, validator: (v) => v.length >= 32 ? { ok: true } : { ok: false, message: 'muss mindestens 32 Zeichen lang sein' }, description: 'Session-Signatur-Secret (min. 32 Zeichen)' },
  { key: 'SCRAPE_TOKEN', required: true, validator: (v) => v.length >= 16 ? { ok: true } : { ok: false, message: 'muss mindestens 16 Zeichen lang sein' }, description: 'Prometheus/Metrics-Scrape-Token' },

  // === AI / GPU-Flotte ===
  { key: 'AI_MODE', required: false, validator: (v) => ['off', 'on-no-visuals', 'on-with-visuals', 'pseudo-gpu'].includes(v) ? { ok: true } : { ok: false, message: 'muss off | on-no-visuals | on-with-visuals | pseudo-gpu sein' }, description: 'AI-Betriebsmodus' },
  { key: 'AI_FLEET_WAKE', required: false, validator: (v) => ['0', '1', 'true', 'false'].includes(v) ? { ok: true } : { ok: false, message: 'muss 0 oder 1 sein' }, description: 'Pod-Wecken aktiv (1) oder deaktiviert (0)' },
  { key: 'AI_POD_READY_TIMEOUT_MS', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein (ms)' }; }, description: 'Max. Wartezeit auf Pod /ready (ms)' },
  { key: 'AI_POD_READY_POLL_MS', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein (ms)' }; }, description: 'Poll-Intervall für /ready (ms)' },
  { key: 'AI_MAX_AI_EUR_PER_HOUR', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein (EUR/h)' }; }, description: 'Hartes Kostenlimit für GPU-Flotte (EUR/h)' },
  { key: 'AI_POD_AUTOSTOP_IDLE_MS', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein (ms)' }; }, description: 'Leerlaufzeit bis Auto-Stop (ms)' },
  { key: 'AI_POD_AUTOSTOP_SWEEP_MS', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein (ms)' }; }, description: 'Prüfabstand für Auto-Stop (ms)' },
  { key: 'AI_USD_TO_EUR', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein' }; }, description: 'USD->EUR Kurs für Budget-Rechnung' },
  { key: 'AI_MAX_FLEET_EUR_PER_HOUR', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein (EUR/h)' }; }, description: 'Max. Flottenkosten (EUR/h)' },

  // === Redis (optional, Multi-Instanz) ===
  { key: 'REDIS_URL', required: false, validator: (v) => v.startsWith('redis://') || v.startsWith('rediss://') ? { ok: true } : { ok: false, message: 'muss redis:// oder rediss:// sein' }, description: 'Redis-Verbindungs-URL' },
  { key: 'REDIS_SENTINEL_HOSTS', required: false, description: 'Sentinel-Hosts (CSV: host:port,host2:port)' },
  { key: 'REDIS_SENTINEL_MASTER', required: false, description: 'Sentinel-Master-Name' },
  { key: 'REDIS_PASSWORD', required: false, description: 'Redis-Passwort' },

  // === Upload ===
  { key: 'UPLOAD_MAX_MB', required: false, validator: (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? { ok: true } : { ok: false, message: 'muss positive Zahl sein' }; }, description: 'Max. Upload-Größe (MB)' },
  { key: 'UPLOAD_SCAN_POLICY', required: false, validator: (v) => ['best-effort', 'reject', 'quarantine'].includes(v) ? { ok: true } : { ok: false, message: 'muss best-effort | reject | quarantine sein' }, description: 'Scan-Policy bei Player-Ausfall' },

  // === CSP ===
  { key: 'CSP_MODE', required: false, validator: (v) => ['report-only', 'enforce'].includes(v) ? { ok: true } : { ok: false, message: 'muss report-only oder enforce sein' }, description: 'CSP-Modus' },

  // === Kill-Switch ===
  { key: 'KILL_SWITCH', required: false, validator: (v) => ['0', '1', 'true', 'false'].includes(v) ? { ok: true } : { ok: false, message: 'muss 0 oder 1 sein' }, description: 'Kill-Switch aktiv (1) oder aus (0)' },
  { key: 'MAINTENANCE_MODE', required: false, validator: (v) => ['0', '1', 'true', 'false'].includes(v) ? { ok: true } : { ok: false, message: 'muss 0 oder 1 sein' }, description: 'Wartungsmodus' },

  // === Supabase ===
  { key: 'SB_URL', required: false, validator: (v) => !v || v.startsWith('https://') ? { ok: true } : { ok: false, message: 'muss https:// URL sein' }, description: 'Supabase Projekt-URL' },
  { key: 'SB_ANON_PUB', required: false, description: 'Supabase Anon Public Key' },

  // === R2 ===
  { key: 'CFS3_BUCKET', required: false, description: 'R2 Bucket Name' },
  { key: 'CFS3_ACCESS_KEY', required: false, description: 'R2 Access Key' },
  { key: 'CFS3_SECRET_KEY', required: false, description: 'R2 Secret Key' },
  { key: 'CFS3_ENDPOINT', required: false, validator: (v) => !v || v.startsWith('https://') ? { ok: true } : { ok: false, message: 'muss https:// URL sein' }, description: 'R2 Endpoint URL' },
  { key: 'VITE_CFR2_ACCOUNT_ID', required: false, description: 'R2 Account ID (Client)' },
  { key: 'VITE_CFS3_BUCKET', required: false, description: 'R2 Bucket Name (Client)' },

  // === Cloudflare ===
  { key: 'CF_API_TOKEN', required: false, description: 'Cloudflare API Token' },
  { key: 'CF_TOKEN_UT', required: false, description: 'Cloudflare Token (User Tracing?)' },
  { key: 'CF_TOKEN_ACCOUNT', required: false, description: 'Cloudflare Account Token' },
  { key: 'CF_TOKEN_KEY', required: false, description: 'Cloudflare Key Token' },

  // === Frontend ===
  { key: 'VITE_API_BASE_URL', required: false, description: 'API Base URL (Client)' },
  { key: 'VITE_SOCKET_IO_SIGNALING_URL', required: false, description: 'Socket.io Signaling URL (Client)' },
  { key: 'VITE_SIGNALING_WS_URL', required: false, description: 'Signaling WebSocket URL (Client)' },
  { key: 'VITE_SIGNALING_HTTP_URL', required: false, description: 'Signaling HTTP URL (Client)' },
  { key: 'VITE_SIGNALING_TRANSPORT_URL', required: false, description: 'Signaling Transport URL (Client)' },
  { key: 'VITE_V2_AUDIO_MODE', required: false, validator: (v) => ['v1', 'v2'].includes(v) ? { ok: true } : { ok: false, message: 'muss v1 oder v2 sein' }, description: 'Audio-Pfad Version (Client)' },

  // === Rechtstexte ===
  { key: 'STUDIO_PRIVATE_MODE', required: false, validator: (v) => ['on', 'off'].includes(v) ? { ok: true } : { ok: false, message: 'muss on oder off sein' }, description: 'Privates Studio Modus' },

  // === Alarm ===
  { key: 'ALERT_WEBHOOK_TOKEN', required: false, description: 'Alert Webhook Token' },
  { key: 'SLACK_WEBHOOK', required: false, description: 'Slack Webhook URL' },
  { key: 'DISCORD_WEBHOOK', required: false, description: 'Discord Webhook URL' },
  { key: 'TELEGRAM_BOT_TOKEN', required: false, description: 'Telegram Bot Token' },
  { key: 'TELEGRAM_CHAT_ID', required: false, description: 'Telegram Chat ID' },
  { key: 'ALERT_QUIET_HOURS', required: false, validator: (v) => /^\d{1,2}-\d{1,2}$/.test(v) ? { ok: true } : { ok: false, message: 'muss Format HH-HH sein (z.B. 22-7)' }, description: 'Alarm Ruhezeiten' },

  // === Dev ===
  { key: 'AUDIOMONASTRY_DEV_NO_AUTH', required: false, validator: (v) => ['0', '1'].includes(v) ? { ok: true } : { ok: false, message: 'muss 0 oder 1 sein' }, description: 'Auth im Dev-Modus deaktivieren' },

  // === GHCR ===
  { key: 'GHCR_USERNAME', required: false, description: 'GHCR Username' },
  { key: 'GHCR_PASSWORD', required: false, description: 'GHCR Password/Token' },
  { key: 'GHCR_REPO', required: false, description: 'GHCR Repository' },
  { key: 'GHCR_TOKEN', required: false, description: 'GHCR Token' },

  // === Sonstiges ===
  { key: 'ORIGIN_CERT', required: false, description: 'Origin TLS Zertifikat' },
  { key: 'TURN_STATIC_AUTH_SECRET', required: false, description: 'TURN Static Auth Secret' },
  { key: 'B2_BUCKET', required: false, description: 'Backblaze B2 Bucket' },
  { key: 'B2_KEY_ID', required: false, description: 'Backblaze B2 Key ID' },
  { key: 'B2_APP_KEY', required: false, description: 'Backblaze B2 App Key' },
  { key: 'B2_ENDPOINT', required: false, description: 'Backblaze B2 Endpoint' },
];

/**
 * Validiert die Umgebung gegen die Spezifikationen.
 * @throws Error wenn Pflicht-Variablen fehlen oder ungültig sind.
 */
export function validateEnv(env: Record<string, string | undefined> = process.env): void {
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const spec of specs) {
    const value = env[spec.key];
    if (spec.required && (!value || value.trim() === '')) {
      errors.push(`Pflicht-Variable ${spec.key} fehlt (${spec.description ?? 'keine Beschreibung'})`);
      continue;
    }
    if (!value || value.trim() === '') continue; // optional und nicht gesetzt -> ok
    if (spec.validator) {
      const result = spec.validator(value.trim());
      if (!result.ok) {
        errors.push(`${spec.key}: ${result.message}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error('ENV-Validierung fehlgeschlagen:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  }

  if (warnings.length > 0) {
    console.warn('[env] Warnungen:\n' + warnings.map((w) => `  - ${w}`).join('\n'));
  }
}

/**
 * Gibt eine Zusammenfassung der gesetzten/fehlenden Variablen für Logging/Debugging.
 */
export function envSummary(env: Record<string, string | undefined> = process.env): { set: string[]; missing: string[] } {
  const set: string[] = [];
  const missing: string[] = [];
  for (const spec of specs) {
    if (env[spec.key]?.trim()) set.push(spec.key);
    else if (spec.required) missing.push(spec.key);
  }
  return { set, missing };
}