// ============================================================================
// audioMONASTRY · Abbau-Wächter (Cloudflare-Cron, kein Weg von außen)
// ============================================================================
// Alle 5 Minuten: löscht zuerst die GPUs, dann die Flotte, sobald app-1
// (Idle-Auto-Shutdown) ausgeschaltet wurde, und löscht vergessene GPUs auch ohne
// Flotte (gpuGuard.js). Vor dem Löschen zieht er je Knoten einen Snapshot; ohne
// bestätigten Snapshot bleibt der Knoten stehen (INFRA-HETZNER-008).
//
// Starten: Workflow `production-deploy.yml` (`mode=fleet-up`) bzw. bring-up-fleet.sh.
// Login, Start, Ladeseite und Weiterleitung zur App gab es hier bis 2026-12-28;
// sie waren ohne Route nicht erreichbar und sind auf Betreiberentscheid gelöscht.
// ============================================================================

import { runGpuGuard } from './gpuGuard.js';

const HETZNER = 'https://api.hetzner.cloud/v1';
const NAME_PREFIX = 'audiomonastry-';
/** Die vier Knoten der Flotte; Servertypen stehen in scripts/hetzner/provision-fleet.sh. */
const FLEET = ['app-1', 'sfu-1', 'media-1', 'edge-1'].map((node) => NAME_PREFIX + node);

const SNAPSHOT_PREFIX = 'audiomonastry-snapshot-';
const SNAPSHOT_RETENTION = 2; // je Rolle die letzten 2 Snapshots behalten

async function hz(env, method, path, payload) {
  const init = {
    method,
    headers: {
      Authorization: `Bearer ${env.HCLOUD_TOKEN}`,
      'Content-Type': 'application/json',
    },
  };
  if (payload) init.body = JSON.stringify(payload);
  const res = await fetch(HETZNER + path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) data.__http = res.status;
  return data;
}

const hzGet = (env, path) => hz(env, 'GET', path);
const hzPost = (env, path, payload) => hz(env, 'POST', path, payload);
const hzDelete = (env, path) => hz(env, 'DELETE', path);

/** `strict`: ein abgelehnter Schlüssel darf nicht wie "0 Server" aussehen. */
async function fleetServers(env, { strict = false } = {}) {
  const data = await hzGet(env, '/servers?per_page=50');
  if (strict && !Array.isArray(data.servers)) throw new Error(`Hetzner-Inventar unlesbar (HTTP ${data.__http ?? '?'})`);
  const map = {};
  for (const s of data.servers ?? []) {
    if (FLEET.includes(s.name)) map[s.name] = s;
  }
  return map;
}

function hasFleetSnapshotPrefix(img) {
  return (
    String(img?.name ?? '').startsWith(SNAPSHOT_PREFIX) ||
    String(img?.description ?? '').startsWith(SNAPSHOT_PREFIX)
  );
}

function isFleetSnapshot(img) {
  return img?.labels?.app === 'audioMONASTRY' || hasFleetSnapshotPrefix(img);
}

function snapshotRoleOf(img) {
  const fromLabel = img?.labels?.role;
  if (fromLabel) return fromLabel;
  // Ältere Snapshots tragen kein Label, nur die Beschreibung.
  const text = `${img?.name ?? ''} ${img?.description ?? ''}`;
  const match = text.match(new RegExp(`${SNAPSHOT_PREFIX}(app|sfu|media|edge)(?![a-z])`));
  if (match) return match[1];
  return null;
}

async function listSnapshots(env) {
  const data = await hzGet(env, '/images?type=snapshot&per_page=100&sort=created:desc');
  return (data.images ?? []).filter(isFleetSnapshot);
}

async function createServerSnapshot(env, server, role) {
  const payload = {
    description: `${SNAPSHOT_PREFIX}${role}-${new Date().toISOString().slice(0, 10)}`,
    type: 'snapshot',
    labels: {
      app: 'audioMONASTRY',
      role,
      'snapshot-of': server.name,
    },
  };
  const result = await hzPost(env, `/servers/${server.id}/actions/create_image`, payload);
  return {
    server: server.name,
    action: result.action?.id ?? null,
    error: result.__http ? `HTTP ${result.__http}` : null,
  };
}

/** Je Rolle nur die letzten SNAPSHOT_RETENTION Snapshots behalten (Snapshots kosten ~0,01 €/GB/Monat). */
async function pruneSnapshots(env) {
  const byRole = {};
  for (const img of await listSnapshots(env)) {
    const role = snapshotRoleOf(img);
    if (role) (byRole[role] ??= []).push(img);
  }
  for (const list of Object.values(byRole)) {
    list.sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')));
    for (const img of list.slice(SNAPSHOT_RETENTION)) await hzDelete(env, `/images/${img.id}`);
  }
}

/** Rolle eines Servers: Label, sonst aus dem kanonischen Namen. */
function serverRole(server) {
  const label = String(server?.labels?.role ?? '').trim();
  if (label) return label;
  const name = String(server?.name ?? '');
  const match = name.match(new RegExp(`^${NAME_PREFIX}(app|sfu|media|edge)(?![a-z])`));
  return match ? match[1] : null;
}

/** Action-Status bis `deadline` pollen (Hetzner: running|success|error). */
async function waitForAction(env, actionId, deadline) {
  // Bewusst begrenzt: unbegrenztes Warten wuerde den Cron-Lauf abschneiden (Worker-Wall-Clock).
  // 45 s: der Free-Plan erlaubt 50 Aufrufe je Lauf. Mit 5 s brach der Lauf nach gut drei
  // Minuten ab, löschte nichts und legte beim nächsten Cron neue Snapshots an.
  const pollMs = Number(env.SNAPSHOT_POLL_MS ?? 45_000);
  for (;;) {
    const data = await hzGet(env, `/actions/${actionId}`);
    const status = String(data?.action?.status ?? 'unknown');
    if (status === 'success' || status === 'error') return status;
    if (data?.__http < 500) return `http-${data.__http}`;
    // Deadline erreicht: Abbruch (der Snapshot laeuft serverseitig weiter) -
    // geloescht wird dann NICHT.
    if (Date.now() + pollMs > deadline) return 'timeout';
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** Snapshot je Server anlegen und auf Abschluss warten (Budget: `env`-Sekunden). */
async function snapshotFleet(env, list) {
  const budgetMs = Number(env.STOP_SNAPSHOT_TIMEOUT_S ?? 600) * 1000;
  const entries = [];
  for (const server of list) {
    const role = serverRole(server);
    if (!role) {
      entries.push({ server: server.name, action: null, ok: false, error: 'keine Rolle ermittelbar' });
      continue;
    }
    // Alle create_image-Aufrufe zuerst (die Snapshots laufen serverseitig
    // parallel) - so kostet das Warten das Maximum, nicht die Summe.
    const snap = await createServerSnapshot(env, server, role);
    entries.push({ ...snap, ok: false });
  }
  const deadline = Date.now() + budgetMs;
  for (const entry of entries) {
    if (!entry.action) {
      entry.error = entry.error ?? 'kein Action-Id (Snapshot-Anlage fehlgeschlagen)';
      continue;
    }
    const status = await waitForAction(env, entry.action, deadline);
    entry.ok = status === 'success';
    if (!entry.ok) entry.error = entry.error ?? `Snapshot-Status ${status}`;
  }
  return entries;
}

/** Löscht die Knoten mit bestätigtem Snapshot; nennt gelöschte und stehen gebliebene. */
async function stopFleet(env, list) {
  // 1. Snapshots anlegen und bestaetigen lassen (INFRA-HETZNER-008).
  const snapByServer = new Map((await snapshotFleet(env, list)).map((s) => [s.server, s]));

  // 2. Nur Server mit FERTIGEM Snapshot loeschen; alles andere bleibt stehen und
  //    wird gemeldet (kein stiller Datenverlust).
  const deleted = [];
  const skipped = [];
  for (const s of list) {
    const snap = snapByServer.get(s.name);
    if (!snap?.ok) {
      skipped.push({ server: s.name, reason: snap?.error ?? 'Snapshot nicht bestaetigt' });
      continue;
    }
    const gone = await hzDelete(env, `/servers/${s.id}`);
    if (gone.__http && gone.__http !== 404) skipped.push({ server: s.name, reason: `Löschen fehlgeschlagen (HTTP ${gone.__http})` });
    else deleted.push(s.name);
  }

  // 3. Floating-IPs nur loeschen, wenn wirklich KEIN Server uebrig ist - sonst
  //    zeigt die DNS auf eine IP, die noch von einem laufenden Knoten genutzt wird.
  if (skipped.length === 0) {
    const fips = await hzGet(env, '/floating_ips?per_page=100');
    for (const fip of fips.floating_ips ?? []) {
      if (fip.name !== 'audiomonastry-floating' && String(fip.labels?.app ?? '').toLowerCase() !== 'audiomonastry') continue;
      await hzDelete(env, `/floating_ips/${fip.id}`);
    }
    // Die Adressen gehören jetzt niemandem: der nächste Besitzer könnte sonst ein Zertifikat für die
    // Domain holen. wire-dns.py legt die Records beim nächsten Flottenstart neu an.
    if (deleted.length > 0) {
      for (const name of ['@', 'www', 'sfu', 'master']) await hzDelete(env, `/zones/${env.APP_DOMAIN || 'audiomonastry.de'}/rrsets/${name}/A`);
    }
  }

  // 4. Retention wie im CLI-Pfad: letzten SNAPSHOT_RETENTION je Rolle behalten.
  await pruneSnapshots(env);
  return { deleted, skipped };
}

export default {
  async scheduled(event, env) {
    // Ohne Hetzner-Schlüssel keine Server anfassen. Der GPU-Wächter läuft trotzdem.
    let servers = null;
    let note;
    try {
      if (!env.HCLOUD_TOKEN) throw new Error('HCLOUD_TOKEN fehlt');
      servers = await fleetServers(env, { strict: true });
      note = `${Object.keys(servers).length} Server`;
    } catch (e) {
      note = `FEHLER: ${e.message}`;
      console.error(`[portal] ${note}`);
    }

    // Auto-Stopp: Sobald app-1 (Idle-Auto-Shutdown) ausgeschaltet wurde, löschen.
    const app = servers?.['audiomonastry-app-1'];
    const existing = Object.keys(servers ?? {});
    const teardown = existing.length > 0 && (!app || app.status === 'off');

    // Reihenfolge: zuerst die GPUs, dann die Server. Wurden eben GPUs gelöscht, folgen die
    // Server im nächsten Lauf (Aufruf-Limit). Klemmt das GPU-Löschen, werden die Server
    // trotzdem gelöscht; der Wächter hier versucht es alle 5 Minuten weiter.
    const gpus = await runGpuGuard(env, { fleetGone: teardown, appMissing: servers !== null && !app, note });
    if (!teardown || (gpus.deleted > 0 && gpus.left === 0)) return;

    const { deleted, skipped } = await stopFleet(env, Object.values(servers));
    console.log(`[portal] ${deleted.length} von ${existing.length} Servern gelöscht.`);
    for (const { server, reason } of skipped) console.error(`[portal] ${server} bleibt stehen: ${reason}`);
  },
};
