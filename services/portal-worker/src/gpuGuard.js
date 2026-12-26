// ============================================================================
// GPU-Wächter: letzte Sicherung gegen vergessene Vast-GPUs (Betreiber 2026-12-26).
// Läuft im Portal-Cron (alle 5 min), also außerhalb der vier Hetzner-Server, die
// nach der Nutzung samt Lifecycle-Worker gelöscht werden.
//
//   * Flotte wird abgebaut (app-1 aus oder weg): eigene GPUs sofort löschen.
//   * App 45 min nicht erreichbar: löschen.
//   * App erreichbar, aber untätig seit Leerlaufgrenze + Karenz: löschen
//     (der normale Abbau blieb aus).
//   * App aktiv: nie löschen.
//
// Kontakt ist nur eine JSON-Antwort von /api/idle-signal über gültiges TLS. Lehnt die
// App beide Tokens ab (401/403), lebt sie, nur das Verdikt fehlt: dann wird nicht
// gelöscht, sonst beendete ein vertauschtes Token eine laufende Show. Schaltet sich
// app-1 danach selbst ab, greift die erste Regel.
//
// Gelöscht wird nach Label-Präfix und am Vast-Inventar bestätigt. Zustand und letztes
// Ergebnis stehen im KV `GPU_GUARD` unter `state`. Pause für GPU-Tests ohne App: KV
// `pause` = ISO-Zeitpunkt, höchstens 6 Stunden voraus.
// ============================================================================
const VAST = 'https://console.vast.ai';
export const GPU_LABEL_PREFIX = 'audiomonastry-vast-';
export const GRACE_MS = 45 * 60_000;
export const IDLE_MS = 30 * 60_000;
const MAX_PAUSE_MS = 6 * 3600_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function vast(env, method, path) {
  await sleep(Number(env.VAST_PAUSE_MS ?? 1100)); // Vast drosselt schnellere Folgen mit 429
  const res = await fetch(VAST + path, { method, headers: { Authorization: `Bearer ${env.VAST_API_KEY}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Vast HTTP ${res.status}`);
  return res.json().catch(() => ({}));
}

/** Alle eigenen Instanzen, auch gestoppte (deren Platte kostet weiter). Wirft bei unklarem Inventar. */
async function ownedGpus(env) {
  const owned = [];
  const seen = new Set();
  let cursor = '';
  do {
    const page = await vast(env, 'GET', `/api/v1/instances/?limit=25${cursor ? `&after_token=${encodeURIComponent(cursor)}` : ''}`);
    const batch = page.instances ?? page.results ?? page.data;
    if (!Array.isArray(batch)) throw new Error('Vast-Inventar unlesbar');
    for (const item of batch) {
      if (seen.has(item.id)) throw new Error('Vast-Inventar wiederholt sich');
      seen.add(item.id);
      if (String(item.label ?? '').startsWith(GPU_LABEL_PREFIX)) owned.push(item);
    }
    cursor = page.next_token ?? '';
  } while (cursor);
  return owned;
}

/** Eigene GPUs löschen. `left` = Rest laut Inventar (0 = bestätigt leer). */
export async function destroyOwnedGpus(env, known) {
  if (!env.VAST_API_KEY) return { deleted: 0, left: null, error: 'VAST_API_KEY fehlt' };
  const items = known ?? await ownedGpus(env);
  for (const item of items) {
    // Eine hängende Instanz darf die übrigen nicht blockieren; das Inventar entscheidet.
    await vast(env, 'DELETE', `/api/v0/instances/${Number(item.id)}/`).catch((e) => console.error(`[gpu] ${item.label}: ${e.message}`));
  }
  // Ein Versuch je Lauf (Free-Plan: 50 Aufrufe); der nächste Cron-Lauf macht weiter.
  const left = items.length === 0 ? 0 : (await ownedGpus(env)).length;
  return { deleted: items.length - left, left };
}

/** {verdict:'active'|'idle', idleMs} | {verdict:'refused'} | null (kein Kontakt). */
export async function probeApp(env) {
  const url = `https://${env.APP_DOMAIN || 'audiomonastry.de'}/api/idle-signal?thresholdSec=${IDLE_MS / 1000}`;
  let refused = false;
  for (const [header, token] of [['x-scrape-token', env.SCRAPE_TOKEN], ['x-studio-token', env.STUDIO_ACCESS_TOKEN]]) {
    if (!token) continue;
    try {
      const res = await fetch(url, { headers: { [header]: token, accept: 'application/json' }, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
      const data = await res.json();
      if (res.status === 401 || res.status === 403) { refused = true; continue; }
      if (res.status !== 200 || !['active', 'idle'].includes(data?.verdict)) return null;
      const age = data.activityAgeSec;
      return { verdict: data.verdict, idleMs: Number.isFinite(age) && age >= 0 ? age * 1000 : 0 };
    } catch { return null; }
  }
  return refused ? { verdict: 'refused' } : null;
}

/** Reine Entscheidung bei vorhandenen GPUs. */
export function decide(state, contact, now) {
  // Uhr zurückgestellt: nie in die Zukunft warten.
  const past = (key) => (Number.isFinite(state?.[key]) && state[key] > 0 ? Math.min(state[key], now) : null);
  const min = (ms) => Math.floor(ms / 60_000);
  const since = past('instancesSince') ?? now;
  const last = past('lastContact');
  const next = { instancesSince: since };
  if (contact) {
    next.lastContact = now;
    if (contact.verdict === 'active') return { doomed: false, reason: 'App aktiv', next };
    if (contact.verdict === 'refused') return { doomed: false, reason: 'App lehnt SCRAPE_TOKEN und STUDIO_ACCESS_TOKEN des Portals ab', next };
    const idleSince = past('idleSince') ?? now;
    next.idleSince = idleSince;
    // Eigene Beobachtung UND Angabe der App: sonst stürbe eine frische Flotte neben einer lange untätigen App.
    const doomed = contact.idleMs >= IDLE_MS + GRACE_MS && now - Math.max(idleSince, since) >= GRACE_MS;
    return { doomed, reason: `App untätig seit ${min(contact.idleMs)} min`, next };
  }
  if (last !== null) next.lastContact = last;
  const silent = now - Math.max(since, last ?? 0);
  return { doomed: silent >= GRACE_MS, reason: `kein Kontakt zur App seit ${min(silent)} min`, next };
}

/**
 * Ein Cron-Lauf. `fleetGone` = die Hetzner-Flotte wird gerade abgebaut. `appMissing` = laut Hetzner
 * gibt es app-1 nicht: dann keine Anfrage, denn der DNS-Eintrag kann noch auf eine abgegebene
 * Adresse zeigen, und ein fremder Server bekäme unsere Tokens.
 */
export async function runGpuGuard(env, { fleetGone = false, appMissing = false, note = '', now = Date.now() } = {}) {
  let next = {};
  let result;
  let sweep = { deleted: 0, left: null };
  try {
    if (!env.GPU_GUARD) throw new Error('KV GPU_GUARD fehlt');
    if (!env.VAST_API_KEY) throw new Error('VAST_API_KEY fehlt');
    const state = (await env.GPU_GUARD.get('state', 'json')) ?? {};
    next = { instancesSince: state.instancesSince, lastContact: state.lastContact, idleSince: state.idleSince };
    const gpus = await ownedGpus(env);
    if (gpus.length === 0) {
      next = {}; // nächste Flotte beginnt mit voller Karenz
      sweep.left = 0;
      result = '0 GPUs';
    } else {
      const pause = Date.parse((await env.GPU_GUARD.get('pause')) ?? '');
      const paused = pause > now && pause - now <= MAX_PAUSE_MS;
      const verdict = fleetGone
        ? { doomed: true, reason: 'Flotte wird abgebaut', next }
        : decide(state, appMissing ? null : await probeApp(env), now);
      next = verdict.next;
      sweep.left = gpus.length;
      result = `${gpus.length} GPUs, ${verdict.reason}`;
      if (verdict.doomed && paused) {
        result += ', pausiert';
      } else if (verdict.doomed) {
        sweep = await destroyOwnedGpus(env, gpus);
        result += sweep.left === 0 ? ', gelöscht' : `, LÖSCHEN NICHT BESTÄTIGT (${sweep.left} übrig)`;
        if (sweep.left === 0) next = {};
      }
    }
  } catch (e) {
    result = `FEHLER: ${e.message}`;
  }
  console.log(`[gpu] ${result}`);
  await env.GPU_GUARD?.put('state', JSON.stringify({ ...next, checkedAt: new Date(now).toISOString(), result, fleet: note }))
    .catch((e) => console.error(`[gpu] Zustand nicht schreibbar: ${e.message}`));
  return { ...sweep, result };
}
