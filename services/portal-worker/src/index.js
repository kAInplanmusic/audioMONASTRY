// ============================================================================
// audioMONASTRY Portal Worker – Login/Wake/Ladebildschirm/Proxy/Auto-Delete
// ============================================================================
// Laufzeit: Cloudflare Workers (kostenlos). Kein Server, 0 € Fixkosten.
// Verhalten:
//   GET  /              -> Flotte AN: Proxy auf app-1 · Flotte AUS: Login-Seite
//   GET  /portal        -> Portal-Seite (Login oder Ladebildschirm/Status)
//   POST /api/login     -> Admin-Login, setzt signiertes Session-Cookie
//   POST /api/wake      -> erstellt die 5 Hetzner-Server (cloud-init bootstrappt)
//   GET  /api/status    -> Flotten-Status (für Ladebildschirm-Polling)
//   POST /api/stop      -> zieht je Knoten einen Snapshot und löscht DANN die
//                          Flotte (Kosten stoppen); ohne bestätigten Snapshot
//                          bleibt der Knoten stehen (INFRA-HETZNER-008)
//   Cron */5 * * * *    -> löscht zuerst die GPUs, dann die Flotte, sobald app-1
//                          (Idle-Auto-Shutdown) ausgeschaltet wurde; löscht vergessene
//                          GPUs auch ohne Flotte (gpuGuard.js).
// ============================================================================

import { destroyOwnedGpus, runGpuGuard } from './gpuGuard.js';

const HETZNER = 'https://api.hetzner.cloud/v1';

// NOMEN-P1-001: Die Flotte heisst `audiomonastry-*` - es gibt nur noch diese
// eine Schreibweise (Altbestand ausgemustert: Flotte 2026-09-11 gestoppt und
// geloescht, Alt-Firewalls 2026-09-20 geloescht; angelegt wird immer mit dem
// neuen Namen).
//
// INFRA-HETZNER-007: `type` ist der FALLBACK der Rolle. Der produktive Pfad liest
// dieselben Overrides wie die CLI (FLEET_TYPE_APP/SFU/MEDIA/EDGE, siehe
// fleetServerType) - vorher waren die Env-Vorgaben im Portalbetrieb wirkungslos,
// weil nur provision-fleet.sh sie las. Die Fallbacks sind die 4er-Flotte:
// app/sfu/media/edge.
const FLEET = [
  { name: 'audiomonastry-app-1',   type: 'cx43', role: 'app' },
  { name: 'audiomonastry-sfu-1',   type: 'cx33', role: 'sfu' },
  { name: 'audiomonastry-media-1', type: 'cx43', role: 'media' },
  { name: 'audiomonastry-edge-1',  type: 'cx23', role: 'edge' },
];

// INFRA-HETZNER-006: edge-1 startet NUR den Monitoring-Stack - die explizite
// Service-Liste ist Pflicht. Ohne Liste zieht die Basisdatei zusaetzlich `caddy`
// (128M) + `audiomonastry` (2G) + `master-player` (1G) mit: 4672 MiB deklarierte
// Speicher-Limits auf einem cx23 mit 4096 MiB RAM, plus ein zweiter Caddy fuer
// dieselbe Domain. Die Liste entspricht exakt docker-compose.monitoring.yml
// (1472 MiB) und muss mit scripts/hetzner/bring-up-fleet.sh (MONITORING_SERVICES)
// deckungsgleich bleiben - tests/test_hetzner_scripts.py prueft das.
const MONITORING_SERVICES = ['node-exporter', 'cadvisor', 'prometheus', 'alertmanager', 'grafana'];
// Achtung (Ehrlichkeitsgrenze): dieser Pfad greift nur beim Kaltstart mit
// user_data. Wird edge-1 aus einem ALTEN Rollen-Snapshot gebootet, zieht Docker
// dort per `restart: unless-stopped` die damals gestarteten Container wieder
// hoch (caddy/audiomonastry/master-player) - der Wake-Pfad fuehrt dann kein
// Compose aus. Einmalige Bereinigung auf dem Knoten:
//   docker compose -f docker-compose.hetzner.yml -f docker-compose.monitoring.yml \
//     stop caddy audiomonastry master-player
// und danach ein frisches edge-Snapshot ziehen (bring-up-fleet.sh macht den
// Stop fuer den CLI-Pfad automatisch).

/** Formpruefung fuer Hetzner-Servertypen (z. B. `cx23`, `cax31`). */
const SERVER_TYPE_PATTERN = /^[a-z]{2,4}[0-9]{1,3}$/;

/**
 * Servertyp einer Rolle (INFRA-HETZNER-007).
 *
 * Die Variable heisst wie in der CLI `FLEET_TYPE_<ROLLE>` (Grossschreibung),
 * z. B. `FLEET_TYPE_APP=cx43` fuer app-1. Damit sind die Overrides der
 * Konstitution (SSOT.md (Kapitel 4.0) §1.2) im Portalbetrieb wirksam und
 * nicht mehr nur im CLI-Pfad. Ein leerer oder formal ungueltiger Wert wird
 * gemeldet und faellt auf den Rollen-Fallback zurueck (keine stillen Typen).
 *
 * Der Export ist die einzige Named-Export-Ausnahme der Datei: er macht die
 * Aufloesung ohne Cloudflare-Laufzeit pruefbar (node -e 'import(...)').
 */
export function fleetServerType(env, role) {
  const fallback = FLEET.find((f) => f.role === role)?.type ?? '';
  const key = `FLEET_TYPE_${String(role).toUpperCase()}`;
  const override = String(env?.[key] ?? '').trim().toLowerCase();
  if (!override) return fallback;
  if (!SERVER_TYPE_PATTERN.test(override)) {
    console.warn(`[portal] ${key}="${override}" ist kein Hetzner-Servertyp - nutze ${fallback}`);
    return fallback;
  }
  return override;
}

const NAME_PREFIX = 'audiomonastry-';
/**
 * Compose-PROJEKTNAME der Flotte (F10).
 *
 * Ohne top-level `name:` in der Compose-Datei bzw. ohne COMPOSE_PROJECT_NAME
 * leitet `docker compose` den Projektnamen aus dem VERZEICHNIS ab, in dem es
 * laeuft. Auf einem Bestands-Knoten mit anders benanntem Pfad entstand dadurch
 * ein zweites Projekt: eigene Volumes (`<alt>_caddy_data`), eigene
 * Container-Labels - waehrend die Container-Namen (container_name) gleich
 * blieben und der Watchdog die Altinstallation nicht mehr fand. Der
 * Projektname wird deshalb ueberall explizit gesetzt (Cloud-Init hier, deploy.sh,
 * bring-up-fleet.sh, auto-repair.sh) - Quelle ist dieselbe Konstante wie das
 * top-level `name:` in docker-compose.hetzner.yml.
 */
const COMPOSE_PROJECT = NAME_PREFIX.replace(/-$/, '');

/** Kanonischer Flotten-Name zu einem (moeglicherweise fremden) Servernamen. */
function canonicalFleetName(name) {
  const raw = String(name ?? '');
  return FLEET.some((f) => f.name === raw) ? raw : '';
}

const LOCATION = 'fsn1';
const IMAGE = 'ubuntu-24.04';
// OPS-Snapshot: Basis-Image-Name, von dem die Rollen-Snapshots abgeleitet werden.
// Snapshots kosten ~0,01 €/GB/Monat (Cent-Beträge) und beschleunigen den
// Flotten-Start deutlich (kein Docker-Build/cloud-init-Bootstrap je Knoten).
const SNAPSHOT_PREFIX = 'audiomonastry-snapshot-';
const SNAPSHOT_RETENTION = 2; // je Rolle die letzten 2 Snapshots behalten
const PORTAL_DOMAIN = 'audiomonastry.de';
const ORIGIN_HOST = 'origin.audiomonastry.de';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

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
  if (!res.ok && res.status < 500) {
    data.__http = res.status;
  }
  return data;
}

const hzGet = (env, path) => hz(env, 'GET', path);
const hzPost = (env, path, payload) => hz(env, 'POST', path, payload);
const hzDelete = (env, path) => hz(env, 'DELETE', path);

/** `strict`: ein abgelehnter Schlüssel darf nicht wie "0 Server" aussehen. */
async function fleetServers(env, { strict = false } = {}) {
  const data = await hzGet(env, '/servers?per_page=50');
  if (strict && !Array.isArray(data.servers)) throw new Error(`Hetzner-Inventar unlesbar (HTTP ${data.__http ?? '5xx'})`);
  const map = {};
  for (const s of data.servers ?? []) {
    // Schluessel ist der kanonische Name. (Die fruehere Abbildung von
    // Alt-Servernamen ist mit der Bestands-Ausmusterung entfallen - 0 Knoten
    // seit 2026-09-11.)
    const key = canonicalFleetName(s.name);
    if (key) map[key] = s;
  }
  return map;
}

// ---------------------------------------------------------------------------
// OPS-Snapshot: Rollen-Snapshots für schnellen Flotten-Start
// ---------------------------------------------------------------------------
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
  // LIVE-BEFUND 2026-09-18: Die Portal-Snapshots trugen KEIN Label und KEINEN
  // Namen - nur die Beschreibung. Mit der reinen Label-Abfrage fand
  // `findSnapshot()` nie etwas, jeder Wake lief deshalb als Kaltstart mit
  // cloud-init + Build (gemessen: statt Snapshot-Start; `usedSnapshots: {}`).
  // Die Rolle wird daher aus Name/Beschreibung abgeleitet, wenn das Label fehlt.
  const text = `${img?.name ?? ''} ${img?.description ?? ''}`;
  const match = text.match(new RegExp(`${SNAPSHOT_PREFIX}(app|sfu|media|edge)(?![a-z])`));
  if (match) return match[1];
  return null;
}

async function listSnapshots(env) {
  const data = await hzGet(env, '/images?type=snapshot&per_page=100&sort=created:desc');
  return (data.images ?? []).filter(isFleetSnapshot);
}

/** Neuesten verfügbaren Snapshot einer Rolle finden (oder null). */
function findSnapshot(images, role) {
  const candidates = images.filter((img) => img.status === 'available' && snapshotRoleOf(img) === role);
  const matches = (img) =>
    String(img.name ?? '').startsWith(`${SNAPSHOT_PREFIX}${role}`) ||
    String(img.description ?? '').startsWith(`${SNAPSHOT_PREFIX}${role}`);
  // Die Kandidaten kommen bereits role-gefiltert herein; der neueste gewinnt
  // (die Liste ist nach created:desc sortiert).
  return candidates.find(matches) ?? null;
}

async function createServerSnapshot(env, server, role, meta = {}) {
  const payload = {
    description: `${SNAPSHOT_PREFIX}${role}-${new Date().toISOString().slice(0, 10)}`,
    type: 'snapshot',
    labels: {
      app: 'audioMONASTRY',
      role,
      'snapshot-of': server.name,
      ...(meta.commit ? { commit: String(meta.commit).slice(0, 40) } : {}),
      ...(meta.version ? { version: String(meta.version).slice(0, 40) } : {}),
    },
  };
  const result = await hzPost(env, `/servers/${server.id}/actions/create_image`, payload);
  return {
    server: server.name,
    role,
    description: payload.description,
    commit: meta.commit ?? null,
    version: meta.version ?? null,
    action: result.action?.id ?? null,
    error: result.__http ? `HTTP ${result.__http}` : null,
  };
}

/**
 * Auto-Retention: pro Rolle nur die letzten `keepPerRole` Snapshots behalten.
 * Ältere Snapshots werden gelöscht (Snapshots kosten ~0,01 €/GB/Monat).
 */
async function pruneSnapshots(env, keepPerRole = SNAPSHOT_RETENTION) {
  const images = await listSnapshots(env);
  const byRole = {};
  for (const img of images) {
    const role = snapshotRoleOf(img);
    if (!role) continue;
    (byRole[role] ??= []).push(img);
  }
  const deleted = [];
  for (const [role, list] of Object.entries(byRole)) {
    const sorted = list.sort((a, b) => String(b.created ?? '').localeCompare(String(a.created ?? '')));
    for (const img of sorted.slice(keepPerRole)) {
      const res = await hzDelete(env, `/images/${img.id}`);
      deleted.push({
        image: img.id,
        role,
        description: img.description ?? img.name ?? '',
        ok: !res.__http,
        ...(res.__http ? { http: res.__http } : {}),
      });
    }
  }
  return deleted;
}

async function refreshSnapshots(env, meta = {}) {
  const servers = await fleetServers(env);
  const running = Object.values(servers).filter((s) => s.status === 'running');
  if (running.length === 0) {
    return { ok: false, message: 'Keine laufenden Flotten-Server – Snapshots werden von laufenden Servern erzeugt.' };
  }

  const created = [];
  for (const server of running) {
    const role = server.labels?.role ?? null;
    if (!role) continue;
    created.push(await createServerSnapshot(env, server, role, meta));
  }

  const deleted = await pruneSnapshots(env);
  return {
    ok: created.length > 0,
    created,
    deleted,
    retention: { keepPerRole: SNAPSHOT_RETENTION, hint: 'Letzte 2 Snapshots je Rolle bleiben erhalten.' },
  };
}

async function ensureSshKey(env) {
  const pub = (env.SSH_PUBLIC_KEY ?? '').trim();
  if (!pub) return null;
  const list = await hzGet(env, '/ssh_keys?per_page=100');
  const existing = (list.ssh_keys ?? []).find((k) => k.public_key.trim() === pub);
  if (existing) return existing.id;
  const created = await hzPost(env, '/ssh_keys', { name: 'audioMONASTRY-portal', public_key: pub });
  return created.ssh_key?.id ?? null;
}

// P-7: Cloudflare-IP-Ranges (öffentlicher Endpoint) mit 1h-Cache. Für app-1
// werden 80/443 NUR für Cloudflare geöffnet – der Origin ist dann nicht mehr
// direkt erreichbar und der Hop Cloudflare→Origin läuft nicht mehr offen ins
// Internet (nur Cloudflare-Edge kann den App-Server erreichen).
// BETREIBERENTSCHEID 2026-09-22 (fail-closed, SSOT PROD-P0-PORTAL-FAILOPEN):
// faellt der Abruf aus (Netzfehler, HTTP-Fehler oder eine LEERE Liste), bleibt
// der 80/443-Eintrag WEG und der Origin damit zu. Der Grund wird hier
// mitgefuehrt und laut gemeldet (appHttpFailClosedReason, syncAppFirewall,
// startFleet). Ein Rueckfall auf `0.0.0.0/0` ist ausgeschlossen: der Kommentar
// an dieser Stelle behauptete schon immer "App-Firewall bleibt zu", der
// Codepfad in firewallRules() stellte den Origin aber weltweit offen. Der
// Defekt ist in tests/portalWorkerFleetPorts.test.ts auf das SICHERE Verhalten
// umgeschrieben (rot gegen die alte Fassung).
let cfIpCache = { ips: [], at: 0, error: '' };

/**
 * Cloudflare-IP-Liste MIT Klartextgrund - die EINE Messung des fail-closed-Pfads
 * (keine zweite Wahrheit, keine erfundene Ursache).
 */
async function cloudflareIpRangesDetailed() {
  if (cfIpCache.ips.length > 0 && Date.now() - cfIpCache.at < 60 * 60 * 1000) {
    return { ips: cfIpCache.ips, error: '' };
  }
  try {
    const res = await fetch('https://api.cloudflare.com/client/v4/ips');
    const data = await res.json();
    const v4 = (data.result?.ipv4_cidrs ?? []).filter((c) => c.includes('.'));
    const v6 = (data.result?.ipv6_cidrs ?? []).filter((c) => c.includes(':'));
    const ips = [...v4, ...v6];
    if (ips.length === 0) {
      // Eine leere Liste ist KEIN Erfolg: ohne Bereiche gibt es keine
      // 80/443-Regel - fail-closed mit Grund statt stiller Offenlegung.
      const reason = `Cloudflare-/ips lieferte keine Bereiche (HTTP ${res.status ?? '?'}, success=${data?.success ?? '?'})`;
      cfIpCache = { ips: [], at: 0, error: reason };
      return { ips: [], error: reason };
    }
    cfIpCache = { ips, at: Date.now(), error: '' };
    return { ips, error: '' };
  } catch (e) {
    // Den 1h-Cache NICHT fuellen: kein negatives Caching, das den Ausfall
    // verlaengert - der naechste Aufruf misst frisch. Bis dahin: fail-closed.
    const reason = `Cloudflare-IP-Liste (api.cloudflare.com/client/v4/ips) nicht abrufbar: ${e?.message ?? e}`;
    cfIpCache = { ips: [], at: 0, error: reason };
    console.error(`[portal] FAIL-CLOSED: ${reason} - 80/443 wird nicht gesetzt, der Origin bleibt zu.`);
    return { ips: [], error: reason };
  }
}

/**
 * Klartextgrund, wenn 80/443 wegen fehlender Cloudflare-Liste weggelassen wird.
 * Leerer Text = Liste liegt vor, die Regeln duerfen gesetzt werden.
 */
export function appHttpFailClosedReason(cloudflareIps, error = '') {
  if (Array.isArray(cloudflareIps) && cloudflareIps.length > 0) return '';
  return `Cloudflare-IP-Liste nicht verfuegbar${error ? ` (${error})` : ''}: 80/443 wird bewusst WEGGELASSEN (fail-closed) - der Origin bleibt zu und ist damit auch ueber Cloudflare nicht erreichbar. Kein Rueckfall auf 0.0.0.0/0. Ursache beheben und erneut wecken.`;
}

export function firewallRules(role, cloudflareIps = [], options = {}) {
  const base = [
    { direction: 'in', protocol: 'icmp', source_ips: ['0.0.0.0/0', '::/0'] },
    { direction: 'in', protocol: 'tcp', port: '22', source_ips: ['0.0.0.0/0', '::/0'] },
  ];
  if (role === 'app') {
    // Nur Cloudflare-Edge darf HTTP(S) erreichen (Proxy-Hop abgesichert).
    // FAIL-CLOSED (Betreiberentscheid 2026-09-22): ohne Cloudflare-Liste werden
    // 80/443 WEGGELASSEN - der Origin bleibt zu. Der frueher hier stehende
    // Rueckfall `['0.0.0.0/0', '::/0']` hat den App-Server bei jedem
    // Cloudflare-Ausfall weltweit geoeffnet (Defekt PROD-P0-PORTAL-FAILOPEN).
    // Grund + Meldung liefert appHttpFailClosedReason().
    if (Array.isArray(cloudflareIps) && cloudflareIps.length > 0) {
      base.push({ direction: 'in', protocol: 'tcp', port: '80', source_ips: cloudflareIps });
      base.push({ direction: 'in', protocol: 'tcp', port: '443', source_ips: cloudflareIps });
    }
    // Monitoring-Scrape: der App-Container veroeffentlicht 8080, Prometheus auf
    // dem Monitoring-Knoten scrapt direkt (statt ueber die Domain/Cloudflare).
    // Ohne diese Regel wuerde der naechste set_rules-Lauf die Regel entfernen,
    // die scripts/hetzner/firewall-ensure-app-metrics.py setzt - der App-Job
    // faellt dann still auf health=down. Dieselbe Zahl/Quelle in beiden Quellen.
    const metricsSource = String(options.metricsSourceIp ?? '').trim();
    if (metricsSource) {
      base.push({ direction: 'in', protocol: 'tcp', port: '8080', source_ips: [`${metricsSource}/32`] });
    }
  } else {
    base.push({ direction: 'in', protocol: 'tcp', port: '80', source_ips: ['0.0.0.0/0', '::/0'] });
    base.push({ direction: 'in', protocol: 'tcp', port: '443', source_ips: ['0.0.0.0/0', '::/0'] });
  }
  if (role === 'sfu') {
    base.push({ direction: 'in', protocol: 'udp', port: '40000-40099', source_ips: ['0.0.0.0/0', '::/0'] });
    base.push({ direction: 'in', protocol: 'tcp', port: '40000-40099', source_ips: ['0.0.0.0/0', '::/0'] });
    // F6: TURN/STUN (coturn, docker-compose.turn.yml). Dieselben Zahlen wie in
    // scripts/hetzner/provision.py, services/turn/turnserver.conf und
    // docs/HETZNER_DEPLOY.md.
    base.push({ direction: 'in', protocol: 'udp', port: '3478', source_ips: ['0.0.0.0/0', '::/0'] });
    base.push({ direction: 'in', protocol: 'tcp', port: '3478', source_ips: ['0.0.0.0/0', '::/0'] });
    base.push({ direction: 'in', protocol: 'udp', port: '49152-49201', source_ips: ['0.0.0.0/0', '::/0'] });
    base.push({ direction: 'in', protocol: 'tcp', port: '49152-49201', source_ips: ['0.0.0.0/0', '::/0'] });
  }
  return base;
}

/**
 * Vergleichsform einer Regel: alles, was ihre Bedeutung ausmacht (Richtung,
 * Protokoll, Port, Quellliste sortiert, `description`). Grundlage der
 * Betreiberentscheidung (c) "kein Schreibaufruf, wenn der Zielzustand schon
 * erreicht ist" - und Grundlage dafuer, dass eine Beschreibung nicht still
 * verloren geht.
 */
export function ruleSignature(rule) {
  return JSON.stringify({
    direction: String(rule?.direction ?? ''),
    protocol: String(rule?.protocol ?? ''),
    port: String(rule?.port ?? ''),
    source_ips: [...(rule?.source_ips ?? [])].map(String).sort(),
    description: String(rule?.description ?? ''),
  });
}

/** Regel-Liste als vergleichbare Menge (Reihenfolge zaehlt nicht). */
export function ruleSetSignature(rules) {
  return (Array.isArray(rules) ? rules : []).map(ruleSignature).sort().join('|');
}

/**
 * MERGT die Soll-Regeln in die BESTEHENDE Regel-Liste (statt sie zu ersetzen).
 *
 * Betreiberentscheid 2026-09-22: die Politik von `scripts/hetzner/firewall-ensure.py`
 * ist der Vertrag - fremde Regeln bleiben zeichengleich und `description` bleibt
 * erhalten. Zwei Quell-Semantiken, beide begruendet:
 *   * `sources: 'merge'` (Cross-Node-Vertragsports): die Soll-IP wird in die
 *     VORHANDENE Quellliste AUFGENOMMEN. Mit `skipOpen: true` bleibt eine fuer
 *     `0.0.0.0/0` bzw. `::/0` offene Regel voellig unangetastet (kein Verengen -
 *     genau die Politik von firewall-ensure.py).
 *   * `sources: 'replace'` (Cloudflare-Bereiche auf 80/443): die gemessene
 *     Cloudflare-Liste ERSETZT die alten Bereiche - sonst blieben abgelaufene
 *     Bereiche fuer immer stehen. Das ist der Zweck dieser Funktion (der
 *     CF-Proxy-Hop), nicht die Verengung einer offenen Vertrags-Regel.
 *
 * Rueckgabe: Ziel-Liste + Klartext-Gruende; geschrieben wird nur bei `changed`.
 */
export function mergeRules(current, desired, options = {}) {
  const sources = options.sources === 'replace' ? 'replace' : 'merge';
  const skipOpen = Boolean(options.skipOpen);
  const rules = (Array.isArray(current) ? current : []).map((rule) => ({
    ...rule,
    source_ips: [...(rule?.source_ips ?? [])],
  }));
  const notes = [];
  let changed = false;
  for (const want of desired) {
    const index = rules.findIndex(
      (rule) => rule?.direction === want.direction
        && rule?.protocol === want.protocol
        && String(rule?.port ?? '') === String(want.port ?? ''),
    );
    if (index === -1) {
      // Regel fehlt: anlegen - aber mit der GEMESSENEN Quelle und mit Meldung
      // (Betreiberentscheid c: "fehlt eine Regel, laut melden statt erfinden").
      rules.push({ ...want, source_ips: [...(want.source_ips ?? [])] });
      notes.push(`tcp/${want.port}: Regel fehlte - mit ${(want.source_ips ?? []).join(', ')} angelegt (gemessen, nicht geraten).`);
      changed = true;
      continue;
    }
    const before = rules[index];
    const currentSources = (before.source_ips ?? []).map(String);
    const wantedSources = (want.source_ips ?? []).map(String);
    if (skipOpen && (currentSources.includes('0.0.0.0/0') || currentSources.includes('::/0'))) {
      // Offene Regel: hier passiert NICHTS (keine Verengung, keine Ergaenzung).
      notes.push(`tcp/${want.port}: fuer ALLE offen (0.0.0.0/0 bzw. ::/0) - Regel unveraendert gelassen, keine Verengung.`);
      continue;
    }
    const next = sources === 'replace'
      ? wantedSources
      : [...currentSources, ...wantedSources.filter((ip) => !currentSources.includes(ip))];
    const merged = { ...before, ...want, source_ips: next, ...(before.description ? { description: before.description } : {}) };
    if (ruleSignature(merged) === ruleSignature(before)) continue;
    rules[index] = merged;
    notes.push(`tcp/${want.port}: Quelle ${currentSources.join(', ') || '-'} -> ${next.join(', ')} (weitere Felder/description bleiben).`);
    changed = true;
  }
  return { rules, notes, changed };
}

async function ensureFirewall(env, name, rules) {
  const list = await hzGet(env, `/firewalls?name=${encodeURIComponent(name)}`);
  if ((list.firewalls ?? []).length > 0) {
    // Firewall existiert bereits → Regeln aktualisieren (Cloudflare-IP-Listen
    // ändern sich; sonst kann Cloudflare den Origin nicht mehr erreichen).
    //
    // BETREIBERENTSCHEID 2026-09-22 (c): KEIN Schreibaufruf, wenn der
    // Zielzustand schon erreicht ist - und die bestehenden Regeln werden
    // gemergt statt ersetzt (fremde Regeln + `description` bleiben erhalten).
    // Vorher baute dieser Pfad die Liste bei JEDEM Flottenstart neu auf und
    // entfernte damit z. B. die 8080-Regel des Monitoring-Scrapes.
    const fw = list.firewalls[0];
    const target = mergeRules(fw.rules ?? [], rules ?? [], { sources: 'replace' });
    if (!target.changed) return fw.id;
    await hz(env, 'POST', `/firewalls/${fw.id}/actions/set_rules`, { rules: target.rules });
    return fw.id;
  }
  const created = await hzPost(env, '/firewalls', { name, rules });
  return created.firewall?.id ?? null;
}

// ---------------------------------------------------------------------------
// F1 – Cloudflare-Verdrahtung: jeder Fehlschlag hat einen Klartextgrund
// ---------------------------------------------------------------------------
// BEFUND 2026-09-20 (live gemessen): alle Cloudflare-Credentials in .env.portal
// antworteten mit `9109 Invalid access token`. syncOriginDns() meldete daraufhin
// nur "Cloudflare-Zone nicht gefunden" - der ECHTE Grund (ungueltiger oder zu
// enger Token) war unsichtbar; die Domain lief dauerhaft in HTTP 522, waehrend
// das Portal im Ladebildschirm "startet..." zeigte. Deshalb wird hier jede
// Cloudflare-Antwort in einen Klartextgrund uebersetzt (Fehlercode + Message +
// Betreiberhinweis) und das Ergebnis in /api/wake, /api/wire-fleet UND
// /api/status zurueckgegeben. Der Token selbst wird NIE ausgegeben.
const CF_API = 'https://api.cloudflare.com/client/v4';
/** Codes, die auf ein Token-/Berechtigungsproblem deuten (kein Zonenproblem). */
const CF_AUTH_ERROR_CODES = ['9109', '10000', '6003'];

/** Cloudflare-Fehlerantwort -> Klartextgrund (message + optionaler Hinweis). */
function cloudflareFailure(label, http, data) {
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  const codes = errors.map((e) => String(e?.code ?? '').trim()).filter(Boolean);
  const messages = errors.map((e) => String(e?.message ?? '').trim()).filter(Boolean);
  const detail = [
    codes.length > 0 ? `[${codes.join(', ')}]` : '',
    messages.join('; '),
  ].filter(Boolean).join(' ');
  const authProblem = http === 401 || http === 403 || codes.some((c) => CF_AUTH_ERROR_CODES.includes(c));
  return {
    codes,
    http: http ?? null,
    message: [label, http ? `HTTP ${http}` : '', detail || 'ohne Detail'].filter(Boolean).join(': '),
    ...(authProblem ? {
      hint: `DNS-Verdrahtung fehlt: Token ohne Zone:DNS:Edit (${codes.join(', ') || `HTTP ${http}`}) - Betreiber-Schritte: docs/ORIGIN_TLS_DNS_RUNBOOK.md`,
    } : {}),
  };
}

/**
 * Cloudflare-API-Aufruf (GET/PATCH) mit Klartextfehler.
 * `success === false` zaehlt als Fehler; ein fehlendes `success`-Feld ist bei
 * den von uns gelesenen Endpunkten die Ausnahme und wird als OK gewertet
 * (nur HTTP-Fehler schlagen dann durch). Netz-/Timeoutfehler werden ebenfalls
 * als Klartextgrund zurueckgegeben - kein stilles Scheitern.
 */
async function cloudflareRequest(env, method, path, payload) {
  const token = String(env?.CLOUDFLARE_API_TOKEN ?? '').trim();
  if (!token) {
    return {
      ok: false,
      code: 'token-missing',
      message: `DNS-Verdrahtung fehlt: ${method} ${path} ohne CLOUDFLARE_API_TOKEN im Worker`,
      hint: 'Betreiber-Schritte: docs/ORIGIN_TLS_DNS_RUNBOOK.md',
    };
  }
  const init = { method, headers: { Authorization: `Bearer ${token}` } };
  if (payload) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(payload);
  }
  let res;
  let data = {};
  try {
    res = await fetch(`${CF_API}${path}`, init);
    data = await res.json().catch(() => ({}));
  } catch (err) {
    return {
      ok: false,
      code: 'cloudflare-unreachable',
      message: `Cloudflare-API nicht erreichbar (${method} ${path}): ${String(err?.message ?? err)}`,
    };
  }
  if (!res.ok || data?.success === false) {
    return { ok: false, code: 'cloudflare-error', ...cloudflareFailure(`${method} ${path}`, res.status, data) };
  }
  return { ok: true, http: res.status, data };
}

const cloudflareGet = (env, path) => cloudflareRequest(env, 'GET', path);

/**
 * Synchronisiert den DNS-Record `origin.audiomonastry.de` auf die aktuelle
 * app-1-IP. Die Hetzner-IPs wechseln bei jedem Wake; der Worker-Proxy nutzt
 * ORIGIN_HOST als resolveOverride, daher muss der DNS-Record stimmen.
 *
 * Mit `{ dryRun: true }` wird NICHTS geschrieben, sondern nur der Ist-Zustand
 * gemeldet - so kann /api/status dieselbe Diagnose zeigen, ohne bei jedem
 * Poll einen Schreibzugriff auszuloesen.
 *
 * Ergebnis (immer mit `code` + Klartext-`message`):
 *   ok:false, code: token-missing | no-app-ip | zone-missing | record-missing |
 *                  record-mismatch | cloudflare-error | cloudflare-unreachable
 *   ok:true,  code: ok  (+ changed, record, content)
 */
async function syncOriginDns(env, appIp, options = {}) {
  const dryRun = options.dryRun === true;
  if (!appIp) {
    return { ok: false, code: 'no-app-ip', message: 'origin-DNS nicht gesetzt: app-1 hat noch keine oeffentliche IPv4.' };
  }

  const zone = await cloudflareGet(env, `/zones?name=${PORTAL_DOMAIN}`);
  if (!zone.ok) return { ok: false, ...zone, step: 'zone' };
  const zoneId = zone.data?.result?.[0]?.id;
  if (!zoneId) {
    return {
      ok: false,
      code: 'zone-missing',
      step: 'zone',
      message: `Cloudflare-Zone ${PORTAL_DOMAIN} nicht gefunden (Cloudflare-Antwort ohne Zone)`,
      hint: 'Gehoert der Token zur richtigen Zone? Betreiber-Schritte: docs/ORIGIN_TLS_DNS_RUNBOOK.md',
    };
  }

  const recs = await cloudflareGet(env, `/zones/${zoneId}/dns_records?name=${ORIGIN_HOST}`);
  if (!recs.ok) return { ok: false, ...recs, step: 'record', zoneId };
  const rec = recs.data?.result?.[0];
  if (!rec) {
    return {
      ok: false,
      code: 'record-missing',
      step: 'record',
      zoneId,
      message: `DNS-Record ${ORIGIN_HOST} fehlt in Zone ${PORTAL_DOMAIN}`,
      hint: `A-Record (DNS only) auf die app-1-IPv4 anlegen - Betreiber-Schritte: docs/ORIGIN_TLS_DNS_RUNBOOK.md`,
    };
  }
  const record = { id: rec.id, name: rec.name, type: rec.type, content: rec.content, proxied: rec.proxied === true };

  if (dryRun) {
    const problems = [];
    if (rec.type !== 'A') problems.push(`type=${rec.type} statt A`);
    if (rec.proxied === true) problems.push('proxied=true (Cloudflare-Proxy statt DNS-only)');
    if (rec.content !== appIp) problems.push(`zeigt auf ${rec.content} statt auf app-1 ${appIp}`);
    if (problems.length === 0) {
      return { ok: true, code: 'ok', dryRun, record, message: `origin-DNS ok: ${ORIGIN_HOST} -> ${appIp} (A, DNS-only)` };
    }
    return {
      ok: false,
      code: 'record-mismatch',
      step: 'record',
      dryRun,
      zoneId,
      record,
      message: `origin-DNS falsch verdrahtet: ${ORIGIN_HOST} ${problems.join(', ')}`,
      hint: 'POST /api/wire-fleet korrigiert den Record; Betreiber-Schritte: docs/ORIGIN_TLS_DNS_RUNBOOK.md',
    };
  }

  const needsPatch = rec.content !== appIp || rec.proxied === true;
  if (!needsPatch) {
    return { ok: true, code: 'ok', changed: false, record, content: appIp, message: `origin-DNS ok: ${ORIGIN_HOST} -> ${appIp} (A, DNS-only)` };
  }
  // `proxied: false` wird mitgeschrieben, wenn der Record proxied ist: der
  // Worker proxied selbst per resolveOverride - ein proxied Record loest auf
  // Cloudflare-IPs auf und laeuft in denselben 522-Pfad zurueck (Befund F1).
  const body = { content: appIp, ...(rec.proxied === true ? { proxied: false } : {}) };
  const patched = await cloudflareRequest(env, 'PATCH', `/zones/${zoneId}/dns_records/${rec.id}`, body);
  if (!patched.ok) return { ok: false, ...patched, step: 'patch', zoneId, record };
  return {
    ok: true,
    code: 'ok',
    changed: true,
    recordId: rec.id,
    record: { ...record, content: appIp, proxied: false },
    content: appIp,
    message: `origin-DNS gesetzt: ${ORIGIN_HOST} -> ${appIp} (A, DNS-only)`,
  };
}

// Derselbe Aufruf, aber schreibfrei - mit kurzem Cache, weil der Ladebildschirm
// /api/status alle 4 s pollt und der Cloudflare-GET sonst mitpollen wuerde.
let originDiagnosisCache = { key: '', at: 0, value: null };
export async function syncServiceDns(env, servers) {
  const targets = [
    ['sfu.audiomonastry.de', servers['audiomonastry-sfu-1']],
    ['master.audiomonastry.de', servers['audiomonastry-media-1']],
  ];
  const zone = await cloudflareGet(env, `/zones?name=${PORTAL_DOMAIN}`);
  const zoneId = zone.data?.result?.[0]?.id;
  if (!zone.ok || !zoneId) return { ok: false, code: 'service-zone-unavailable' };
  const records = [];
  for (const [name, server] of targets) {
    const ip = server?.public_net?.ipv4?.ip;
    if (!ip) { records.push({ name, ok: false, code: 'service-ip-unavailable' }); continue; }
    const existing = await cloudflareGet(env, `/zones/${zoneId}/dns_records?name=${name}`);
    if (!existing.ok) { records.push({ name, ok: false, code: 'service-record-unavailable' }); continue; }
    const record = existing.data?.result?.find((r) => r.name === name);
    if (record && record.type !== 'A') { records.push({ name, ok: false, code: 'service-record-conflict' }); continue; }
    if (record?.content === ip && record.proxied === false) {
      records.push({ name, ok: true, changed: false }); continue;
    }
    const path = `/zones/${zoneId}/dns_records` + (record ? `/${record.id}` : '');
    const result = await cloudflareRequest(env, record ? 'PATCH' : 'POST', path,
      { type: 'A', name, content: ip, proxied: false, ttl: 300 });
    records.push({ name, ok: result.ok, changed: result.ok });
  }
  return { ok: records.every((r) => r.ok), records };
}

const ORIGIN_DIAGNOSIS_TTL_MS = 15000;

async function cachedOriginDiagnosis(env, appIp) {
  const key = String(appIp);
  if (originDiagnosisCache.value && originDiagnosisCache.key === key && Date.now() - originDiagnosisCache.at < ORIGIN_DIAGNOSIS_TTL_MS) {
    return { ...originDiagnosisCache.value, cached: true };
  }
  const value = await syncOriginDns(env, appIp, { dryRun: true });
  originDiagnosisCache = { key, at: Date.now(), value };
  return value;
}

/** Klartext-Zusammenfassung der Verdrahtung (ok + Grund) fuer die API-Antworten. */
function wiringSummary(wiring) {
  const missing = [];
  if (!wiring?.appFirewall?.ok) missing.push(`app-Firewall: ${wiring?.appFirewall?.message ?? 'Zustand unbekannt'}`);
  if (!wiring?.dns?.ok) missing.push(`origin-DNS: ${wiring?.dns?.message ?? 'Zustand unbekannt'}`);
  if (!wiring?.ports?.ok) missing.push(`Flotten-Ports: ${wiring?.ports?.message ?? 'Zustand unbekannt'}`);
  // Betreiberentscheid 2026-09-22 (c): "Fehlt eine Regel, laut melden statt
  // erfinden." Die Gruende der Firewall-Pfade (fehlende oder bewusst offen
  // gelassene Regel, weggelassener Metrik-Port) stehen deshalb auch in der
  // Zusammenfassung - nicht nur im Worker-Log.
  const notes = [
    ...(wiring?.appFirewall?.notes ?? []),
    ...(wiring?.ports?.notes ?? []).flatMap((entry) => (entry?.notes ?? []).map((note) => `${entry.firewall}: ${note}`)),
  ].filter(Boolean);
  const withNotes = notes.length > 0 ? { notes } : {};
  if (missing.length === 0) {
    return { ok: true, message: 'Flotten-Verdrahtung vollstaendig (Firewall, origin-DNS, Ports).', ...withNotes };
  }
  return {
    ok: false,
    message: `Flotten-Verdrahtung unvollstaendig - ${missing.join(' | ')}`,
    hint: wiring?.dns?.hint ?? 'Betreiber-Schritte: docs/ORIGIN_TLS_DNS_RUNBOOK.md',
    ...withNotes,
  };
}

/**
 * Aktualisiert die app-Firewall: 80/443 auf die aktuellen Cloudflare-Bereiche,
 * 8080 fuer den Monitoring-Knoten (edge-1).
 *
 * BETREIBERENTSCHEIDUNGEN 2026-09-22:
 *   * fail-closed (a): ohne Cloudflare-Liste werden 80/443 WEGGELASSEN - die
 *     Regel wird entfernt, der Origin bleibt zu. Das wird LAUT gemeldet (Log +
 *     `message`/`notes` im Wake-Ergebnis und im Ladebildschirm); ein Rueckfall
 *     auf 0.0.0.0/0 ist ausgeschlossen (PROD-P0-PORTAL-FAILOPEN).
 *   * Vertrag (b): dieser Pfad besitzt NUR die Ports 80/443/8080 der App-Rolle.
 *     Fremde Regeln bleiben zeichengleich, `description` bleibt erhalten.
 *   * Kein Schreibaufruf, wenn der Zielzustand schon erreicht ist (c).
 *   * Fehlt eine Angabe (edge-1-IP fuer 8080), wird sie gemeldet statt geraten;
 *     8080 traegt dann keine offene Ersatz-Regel (der Scrape meldet down).
 */
async function syncAppFirewall(env) {
  const { ips: cfIps, error: cfError } = await cloudflareIpRangesDetailed();
  const failClosed = appHttpFailClosedReason(cfIps, cfError);
  const list = await hzGet(env, `/firewalls?name=${NAME_PREFIX}app`);
  const fw = (list.firewalls ?? [])[0] ?? null;
  if (!fw) return { ok: false, message: 'app-Firewall nicht gefunden' };
  // Monitoring-Knoten (edge-1) bestimmen: nur er darf den Metrik-Port 8080
  // erreichen. Faellt die Aufloesung aus, bleibt die Regel weg (der Scrape
  // meldet dann down) - statt sie offen fuers ganze Internet zu setzen. Seit
  // dem Betreiberentscheid wird das GEMELDET statt still weggelassen.
  let metricsSourceIp = '';
  let metricsReason = '';
  try {
    const servers = await fleetServers(env);
    metricsSourceIp = servers[`${NAME_PREFIX}edge-1`]?.public_net?.ipv4?.ip ?? '';
  } catch (e) {
    metricsSourceIp = '';
    metricsReason = `Flottenserver-Liste nicht lesbar (${e?.message ?? e})`;
  }
  if (!metricsSourceIp && !metricsReason) {
    metricsReason = `${NAME_PREFIX}edge-1 hat (noch) keine IP`;
  }

  // Eigene Ports: nur sie darf dieser Pfad ersetzen/entfernen. Alles andere ist
  // fremde Regel und bleibt zeichengleich (Vertrag b).
  const ownPorts = new Set(['80', '443', '8080']);
  const existing = Array.isArray(fw.rules) ? fw.rules : [];
  const isOwned = (rule) => rule?.direction === 'in' && rule?.protocol === 'tcp'
    && ownPorts.has(String(rule?.port ?? ''));
  const descriptionOf = (port) => {
    const current = existing.find((rule) => isOwned(rule) && String(rule?.port ?? '') === port);
    return current?.description ? { description: current.description } : {};
  };

  const notes = [];
  const desired = [];
  if (cfIps.length > 0) {
    for (const port of ['80', '443']) {
      desired.push({ direction: 'in', protocol: 'tcp', port, source_ips: [...cfIps], ...descriptionOf(port) });
    }
  } else {
    notes.push(failClosed);
    // Laut ins Worker-Log: der Origin ist ab jetzt zu - das darf nicht still sein.
    console.error(`[portal] FAIL-CLOSED app-Firewall (${fw.name}): ${failClosed}`);
  }
  if (metricsSourceIp) {
    desired.push({ direction: 'in', protocol: 'tcp', port: '8080', source_ips: [`${metricsSourceIp}/32`], ...descriptionOf('8080') });
  } else {
    notes.push(`Port 8080: ${metricsReason} - Regel wird nicht gesetzt (der Prometheus-Scrape meldet dann down), keine offene Ersatz-Regel.`);
    console.warn(`[portal] app-Firewall: ${metricsReason} - 8080 wird nicht gesetzt (fail-closed), kein 0.0.0.0/0.`);
  }

  const target = [...existing.filter((rule) => !isOwned(rule)), ...desired];
  if (ruleSetSignature(target) === ruleSetSignature(existing)) {
    // Zielzustand erreicht: KEIN Schreibaufruf (Betreiberentscheidung c).
    return {
      ok: !failClosed,
      unchanged: true,
      appFirewallId: fw.id,
      metricsSourceIp,
      failClosed: Boolean(failClosed),
      notes,
      ...(failClosed ? { message: failClosed } : {}),
    };
  }
  const result = await hz(env, 'POST', `/firewalls/${fw.id}/actions/set_rules`, { rules: target });
  return {
    ok: Array.isArray(result.actions) && !failClosed,
    appFirewallId: fw.id,
    metricsSourceIp,
    changed: true,
    failClosed: Boolean(failClosed),
    notes,
    ...(failClosed ? { message: failClosed } : {}),
  };
}

// ---------------------------------------------------------------------------
// FIX F2: R2-Zugangsdaten aus EINER Herkunft
// ---------------------------------------------------------------------------
// Der Live-Befund (2026-09-20): app-1 trug R2-Werte unter
// `CFS3_ACCESS_KEY_ID`/`CFS3_SECRET_ACCESS_KEY` – Namen, die der Server nicht
// liest –, während diese Rollen-.env nur die Legacy-Familie `CFR2_*` schrieb.
// Zwei Schreibweisen, zwei Werte, kein Abgleich: der Server fiel still auf ein
// falsches Paar zurück und antwortete mit `SignatureDoesNotMatch`.
//
// Deshalb: der Portal-Worker loest das Paar EINMAL aus seinem Secret auf und
// schreibt BEIDE Namen mit IDENTISCHEM Wert in die Rollen-.env. Der Server liest
// die kanonische Familie (`CFS3_*`), Knoten-Skripte (Backup) die Legacy-Familie
// (`CFR2_*`) – beide zeigen auf dieselbe Quelle. Widerspricht sich das Portal-
// Secret selbst, wird das gemeldet (nicht priorisiert und geschwiegen).
// Die kanonischen Namen sind mit server/r2Config.ts gepinnt:
// tests/portalWorkerR2EnvParity.test.ts haelt beide Seiten zusammen.
const R2_KEY_ALIASES = {
  accessKeyId: ['CFS3_ACCESS_KEY', 'CFS3_ACCESS_KEY_ID', 'CFR2_ACCESS_KEY_ID', 'CFR2_ACCESS_KEY', 'CLOUDFLARE_ACCESS_KEY_ID'],
  secretAccessKey: ['CFS3_SECRET_KEY', 'CFS3_SECRET_ACCESS_KEY', 'CFR2_SECRET_ACCESS_KEY', 'CFR2_SECRET_KEY', 'CLOUDFLARE_SECRET_ACCESS_KEY'],
  accountId: ['CFR2_ACCOUNT_ID', 'CFS3_ACCOUNT_ID', 'CLOUDFLARE_ACCOUNT_ID'],
  bucket: ['CFS3_BUCKET', 'CFR2_BUCKET'],
  publicUrl: ['CFS3_PUBLIC_URL', 'CFR2_PUBLIC_URL'],
  endpoint: ['CFS3_ENDPOINT', 'CFR2_ENDPOINT', 'CFR2_URL'],
};

/** Env-Namen, die der Server als KANONISCH liest (Spiegel von R2_CANONICAL_ENV_KEYS). */
export const R2_CANONICAL_ENV_KEYS = {
  accessKeyId: 'CFS3_ACCESS_KEY',
  secretAccessKey: 'CFS3_SECRET_KEY',
  endpoint: 'CFS3_ENDPOINT',
  bucket: 'CFS3_BUCKET',
  publicUrl: 'CFS3_PUBLIC_URL',
  accountId: 'CFR2_ACCOUNT_ID',
};

const R2_ROLE_KEYS = new Set([
  'CFR2_ACCOUNT_ID', 'CFR2_ACCESS_KEY_ID', 'CFR2_SECRET_ACCESS_KEY', 'CFR2_BUCKET', 'CFR2_PUBLIC_URL',
]);

/** Liest alle gesetzten Varianten eines R2-Feldes (Reihenfolge = Vorrang). */
function r2Field(env, field) {
  const names = (R2_KEY_ALIASES[field] ?? [])
    .map((name) => ({ name, value: String(env[name] ?? '').trim() }))
    .filter((entry) => entry.value);
  return { value: names[0]?.value ?? '', name: names[0]?.name ?? '', all: names };
}

/**
 * R2-Konfiguration des Portals: benutzte Quelle je Feld + Widersprüche.
 * Es werden NIE Werte zurückgegeben, nur Namen/Anzahl – Tokens bleiben im Secret.
 */
export function portalR2Config(env) {
  const accessKeyId = r2Field(env, 'accessKeyId');
  const secretAccessKey = r2Field(env, 'secretAccessKey');
  const accountId = r2Field(env, 'accountId');
  const bucket = r2Field(env, 'bucket');
  const publicUrl = r2Field(env, 'publicUrl');
  const endpoint = r2Field(env, 'endpoint');
  const deviation = [
    ['accessKeyId', accessKeyId], ['secretAccessKey', secretAccessKey], ['accountId', accountId],
    ['bucket', bucket], ['publicUrl', publicUrl],
  ]
    .filter(([, field]) => new Set(field.all.map((entry) => entry.value)).size > 1)
    .map(([field, entry]) => ({ field, chosen: entry.name, names: entry.all.map((e) => e.name) }));
  return {
    accessKeyId: accessKeyId.value,
    secretAccessKey: secretAccessKey.value,
    accountId: accountId.value,
    bucket: bucket.value,
    publicUrl: publicUrl.value,
    endpoint: endpoint.value,
    configured: Boolean(accessKeyId.value && secretAccessKey.value && (accountId.value || endpoint.value) && bucket.value),
    source: [accessKeyId.name, secretAccessKey.name, accountId.name, bucket.name].filter(Boolean).join(' + '),
    deviation,
  };
}

/**
 * Die R2-Zeilen der Rollen-.env: kanonische Namen + Legacy-Spiegel, gleicher Wert.
 * Ohne R2 im Portal-Secret kommt eine leere Liste – dann bleibt der Knoten
 * ausdrücklich unkonfiguriert (`/api/cloud/health` → unconfigured).
 */
export function r2EnvLines(env) {
  const cfg = portalR2Config(env);
  if (!cfg.accessKeyId || !cfg.secretAccessKey) return [];

  const lines = [
    `${R2_CANONICAL_ENV_KEYS.accessKeyId}=${cfg.accessKeyId}`,
    `${R2_CANONICAL_ENV_KEYS.secretAccessKey}=${cfg.secretAccessKey}`,
  ];
  if (cfg.accountId) lines.push(`${R2_CANONICAL_ENV_KEYS.accountId}=${cfg.accountId}`);
  if (cfg.bucket) {
    lines.push(`${R2_CANONICAL_ENV_KEYS.bucket}=${cfg.bucket}`);
    // Legacy-Spiegel, damit Knoten-Skripte (z. B. scripts/r2-backup.mjs), die
    // heute `CFR2_*` lesen, denselben Wert sehen – EINE Herkunft, zwei Namen.
    lines.push(`CFR2_ACCESS_KEY_ID=${cfg.accessKeyId}`);
    lines.push(`CFR2_SECRET_ACCESS_KEY=${cfg.secretAccessKey}`);
    lines.push(`CFR2_BUCKET=${cfg.bucket}`);
  }
  if (cfg.endpoint) lines.push(`${R2_CANONICAL_ENV_KEYS.endpoint}=${cfg.endpoint}`);
  if (cfg.publicUrl) lines.push(`CFR2_PUBLIC_URL=${cfg.publicUrl}`);
  return lines;
}

// ---------------------------------------------------------------------------
// Cloud-Init: bootstrapet einen Server komplett (Docker + Repo + .env + Rolle)
// ---------------------------------------------------------------------------
// P-4: Rollen-spezifische Secrets – jeder Knoten bekommt NUR, was er braucht.
// (app = voll, sfu/master/edge/ai = ohne Supabase/R2/AI-Keys.)
// RT-AUDIT-P1-014-F1: AI laeuft lokal (Runpod/eigene Runtime). Von Cloud-AI-
// Anbietern bleibt nur DeepSeek als optionale Zweitmeinung (Positivliste).
const ROLE_ENV_KEYS = {
  app: [
    'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE', 'SUPABASE_ANON_PUB',
    'CFR2_ACCOUNT_ID', 'CFR2_ACCESS_KEY_ID', 'CFR2_SECRET_ACCESS_KEY', 'CFR2_BUCKET', 'CFR2_PUBLIC_URL',
    'DEEPSEEK_API_KEY', 'AI_EXTERNAL_LLM_ALLOWLIST', 'VOICE_AI_RUNTIME_URL', 'VOICE_AI_RUNTIME_TOKEN',
    'STEM_AI_URL', 'MASTER_PLAYER_URL',
    // Betreiber 2026-12-16: kein VAST_API_KEY auf dem App-Server (nur Lifecycle-Worker).
    'AI_POD_TOKEN', 'GHCR_USERNAME', 'GHCR_PASSWORD', 'HF_TOKEN',
    // Betreiber 2026-12-16: gemeinsames Geheimnis App ↔ Vast-Lifecycle-Worker (worker-report).
    'AI_FLEET_WORKER_SECRET',
    // F6: Die RTC-Strecke des App-Knotens. Der Worker kennt die oeffentliche IP
    // des SFU-Knotens zum Cloud-Init-Zeitpunkt NICHT (sie wird erst beim
    // Server-Create vergeben) - sie kann deshalb nicht berechnet werden, sondern
    // kommt aus dem Portal-Secret. Fehlt sie, meldet `rtcEnvWiring()` das laut
    // (Betreiber-Sicht), und /api/webrtc-config sagt ehrlich "kein Relay" statt
    // still nur STUN zu liefern. Der CLI-Pfad (bring-up-fleet.sh) setzt dieselben
    // Werte automatisch ueber scripts/hetzner/wire-rtc.sh.
    'SFU_SIGNALING_URL', 'SFU_SIGNALING_PATH',
    'TURN_URLS', 'TURN_TTL_SECONDS', 'TURN_STATIC_AUTH_SECRET',
  ],
  // F7-Fix: SIGNALING_ALLOWED_ORIGINS stand hier als Rollen-Schluessel – die
  // Liste wird jetzt unten für JEDEN Knoten berechnet (envFile), ein zweiter
  // Eintrag ueber die Env wuerde sie nur doppelt/unklar schreiben.
  // F6: Der SFU-Knoten bekommt das TURN-Secret (coturn prueft damit die
  // kurzlebigen Credentials) und den Realm; die oeffentliche IP ermittelt er
  // beim Bootstrap selbst.
  sfu: ['TURN_STATIC_AUTH_SECRET', 'TURN_REALM', 'SFU_SIGNALING_URL', 'SFU_SIGNALING_PATH'],
  master: [],
  edge: ['GF_SECURITY_ADMIN_PASSWORD'],
  ai: ['STEM_AI_URL'],
  // Vast-Lifecycle-Worker (scripts/hetzner/install-vast-lifecycle-worker.sh). Läuft auf edge-1 mit eigener
  // Datei /etc/audiomonastry-lifecycle/worker.env, nie auf app-1; die .env von edge-1 bleibt ohne VAST_API_KEY.
  // Keine Supabase-, Studio- oder Cloud-AI-Schlüssel außer dem Studio-Token für den Status-Abruf (envFile).
  lifecycle: ['VAST_API_KEY', 'AI_FLEET_WORKER_SECRET', 'AI_POD_TOKEN', 'GHCR_USERNAME', 'GHCR_PASSWORD', 'HF_TOKEN'],
};

/**
 * F6: Zustand der RTC-Verdrahtung aus Betreiber-Sicht (Portal-/Wiring-Report).
 *
 * Der Befund war: `/api/webrtc-config` lieferte nur STUN und der Client verband
 * die SFU same-origin - beides ohne Warnung. Diese Funktion benennt in
 * Klartext, was fehlt, statt einen Scheinerfolg zu melden.
 */
export function rtcEnvWiring(env = {}) {
  const sfuUrl = String(env.SFU_SIGNALING_URL ?? '').trim();
  const turnUrls = String(env.TURN_URLS ?? '').trim();
  const turnSecret = String(env.TURN_STATIC_AUTH_SECRET ?? '').trim();
  const turnList = turnUrls.split(',').map((u) => u.trim()).filter(Boolean);
  const problems = [];
  if (!/^https?:\/\/[^\s/]+/i.test(sfuUrl)) {
    problems.push('SFU_SIGNALING_URL fehlt/ist keine absolute http(s)-URL - der Client haette keine SFU-Adresse');
  }
  if (!turnList.some((u) => /^turns?:/i.test(u))) {
    problems.push('TURN_URLS fehlt - /api/webrtc-config liefert nur STUN');
  }
  if (!turnSecret) {
    problems.push('TURN_STATIC_AUTH_SECRET fehlt - ohne Secret keine kurzlebigen TURN-Credentials');
  }
  return {
    ok: problems.length === 0,
    sfuUrl: sfuUrl || null,
    turnUrls: turnList,
    turnSecret: Boolean(turnSecret),
    problems,
  };
}

/**
 * F7-Fix: Erlaubte WebRTC-/Signalisierungs-Origins (CSV) für die Knoten-.env.
 *
 * Vorher stand hier fest `SIGNALING_ALLOWED_ORIGINS=*` – damit reflektierte der
 * Signaling-Endpunkt jede Fremd-Origin (`Access-Control-Allow-Origin: *`, live
 * gemessen am 2026-09-20 mit `Origin: https://evil.example`); der einzige
 * verbliebene Schutz war das Handshake-Token. Die Liste ist jetzt hart:
 * die eigene Produktions-Domain plus die lokalen Vite-Test-Origins.
 *
 * Ein ausdruecklich gesetzter Wert (`env.SIGNALING_ALLOWED_ORIGINS`) wird
 * uebernommen, `*` jedoch NICHT – die Wildcard ist genau der Befund.
 */
export function signalingAllowedOrigins(env) {
  const explicit = String(env.SIGNALING_ALLOWED_ORIGINS ?? '').trim();
  if (explicit && explicit !== '*') return explicit;
  const domain = String(env.APP_DOMAIN || 'audiomonastry.de').trim().replace(/^https?:\/\//, '');
  const origins = [`https://${domain}`];
  if (!domain.startsWith('www.')) origins.push(`https://www.${domain}`);
  // Lokale Test-Clients (Vite dev 5173 / preview 4173) – die Audit-Auflage
  // lautet ausdruecklich "Produktions-Domain + lokale Test-Origins".
  origins.push(
    'http://localhost:5173', 'http://127.0.0.1:5173',
    'http://localhost:4173', 'http://127.0.0.1:4173',
  );
  return origins.join(',');
}

export function envFile(env, role) {
  // Site-Adresse je Rolle: app-1 dient die Produktions-Domain (Origin-TLS,
  // Cloudflare-Origin-Zertifikat). Der SFU-Knoten braucht SEINE EIGENE Site -
  // sonst schreibt diese Zeile `DOMAIN=` leer und Caddy lauscht dort nur auf :80
  // (live gemessen 2026-09-21: kein TLS auf sfu-1, Client haette ws:// nutzen
  // muessen und waere als Mixed Content blockiert worden). Quelle ist die
  // Signalisierungs-URL, die der Betreiber im Portal-Secret setzt.
  const sfuHost = String(env.SFU_SIGNALING_URL ?? '').trim().replace(/^https?:\/\//i, '').split('/')[0];
  const lines = [
    `DOMAIN=${role === 'app' ? (env.APP_DOMAIN || 'audiomonastry.de') : role === 'sfu' ? sfuHost : ''}`,
    `SIGNALING_ALLOWED_ORIGINS=${signalingAllowedOrigins(env)}`,
  ];
  if (role === 'app') {
    lines.push('ENABLE_SFU=0');
    if (env.SUPABASE_URL) lines.push(`VITE_SUPABASE_URL=${env.SUPABASE_URL}`, `VITE_SB_URL=${env.SUPABASE_URL}`);
    if (env.SUPABASE_ANON_PUB) lines.push(`VITE_SUPABASE_ANON_PUB=${env.SUPABASE_ANON_PUB}`, `VITE_SB_ANON_PUB=${env.SUPABASE_ANON_PUB}`);
    lines.push('AI_GPU_PROVIDER=vast', 'AI_FLEET_MODE=pods',
      'AI_MAX_AI_EUR_PER_HOUR=8', 'AI_MAX_FLEET_EUR_PER_HOUR=8');
    // P-1: Studio-Token nur auf den App-Knoten (der einzige mit /api + Socket.io).
    if (env.STUDIO_ACCESS_TOKEN) {
      lines.push(`STUDIO_ACCESS_TOKEN=${env.STUDIO_ACCESS_TOKEN}`);
      lines.push('TRUST_PROXY=1');
    }
  }
  if (role === 'lifecycle') {
    lines.length = 0; // weder Site noch Signalisierung
    lines.push(`VAST_APP_URL=https://${env.APP_DOMAIN || 'audiomonastry.de'}`);
    if (env.STUDIO_ACCESS_TOKEN) lines.push(`VAST_APP_TOKEN=${env.STUDIO_ACCESS_TOKEN}`);
  }
  for (const key of ROLE_ENV_KEYS[role] ?? []) {
    // F2: R2 kommt NICHT aus der starren Schlüsselliste, sondern aus
    // `r2EnvLines()` – eine Herkunft, konsistente Namen (siehe dort).
    if (role === 'app' && R2_ROLE_KEYS.has(key)) continue;
    const v = env[key];
    if (v && String(v).trim()) lines.push(`${key}=${String(v).trim()}`);
  }
  if (role === 'app' || role === 'lifecycle') {
    const r2Lines = r2EnvLines(env);
    if (r2Lines.length === 0) {
      // Ohne R2 im Portal-Secret bleibt der Knoten bewusst unkonfiguriert – laut,
      // damit der Betreiber es VOR dem Boot sieht (sonst steht es erst in
      // /api/cloud/health als 'unconfigured').
      lines.push('# R2: keine Zugangsdaten im Portal-Secret (CFS3_* / CFR2_*) – Cloud-Speicher bleibt unkonfiguriert.');
    } else {
      lines.push(...r2Lines);
    }
  }
  return lines.join('\n');
}

// EHRLICHKEITSGRENZE (F1): `userData` laeuft NUR beim Kaltstart (kein Rollen-
// Snapshot vorhanden). Wird app-1 aus einem Rollen-Snapshot gebootet, kommt
// Caddyfile/Zertifikat NICHT von hier - dann ist `deploy.sh` (Origin-Default)
// bzw. der Betreiber-Pfad in docs/ORIGIN_TLS_DNS_RUNBOOK.md zustaendig.
export function bootstrapSourceRef(env) {
  const ref = String(env.DEPLOY_REF || 'fix/model-weight-provisioning-20261110').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(ref) || ref.includes('..') || ref.includes('//')) {
    throw new Error('Invalid deployment ref');
  }
  return ref;
}

function userData(env, role) {
  const token = env.GITHUB_TOKEN ?? '';
  const ref = bootstrapSourceRef(env);
  const pinnedCommit = /^[a-f0-9]{40}$/i.test(String(env.EXPECTED_COMMIT ?? '')) ? String(env.EXPECTED_COMMIT) : '';
  const pinCommands = pinnedCommit
    ? `git -c http.extraheader="$GIT_AUTH_HEADER" -C /opt/audiomonastry fetch --depth 1 origin ${pinnedCommit}\ngit -C /opt/audiomonastry checkout --detach ${pinnedCommit}`
    : '';
  const originCert = String(env.ORIGIN_CERT ?? '');
  const originKey = String(env.ORIGIN_KEY ?? '');
  const envLines = envFile(env, role).replace(/\\/g, '\\\\').replace(/`/g, '\\`');
  return `#!/bin/bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
ORIGIN_CERT='${originCert}'
ORIGIN_KEY='${originKey}'
mkdir -p /opt/audiomonastry
apt-get update -qq
apt-get install -y -qq git curl rsync python3 python3-venv
curl -fsSL https://get.docker.com | sh
# P-4: Token NICHT in der Clone-URL (landet sonst in .git/config) – stattdessen
# als Einmal-Header übergeben und das Remote danach auf die saubere URL setzen.
GIT_AUTH_HEADER="AUTHORIZATION: basic $(printf 'x-access-token:%s' '${token}' | base64 -w0)"
git -c http.extraheader="$GIT_AUTH_HEADER" clone --branch '${ref}' --depth 1 https://github.com/kAInplanmusic/audioMONASTRY.git /opt/audiomonastry 2>/dev/null \\
  || git -C /opt/audiomonastry pull
git -C /opt/audiomonastry remote set-url origin https://github.com/kAInplanmusic/audioMONASTRY.git
${pinCommands}
cat > /opt/audiomonastry/.env <<'ENVEOF'
${envLines}
ENVEOF
cd /opt/audiomonastry
export AUDIOMONASTRY_COMMIT="$(git rev-parse HEAD)"
export AUDIOMONASTRY_VERSION="$(python3 -c 'import json; print(json.load(open("package.json"))["version"])')"
export AUDIOMONASTRY_BUILD_TIME="$(date -u +%FT%TZ)"
# F10: Compose-Projektname EXPLIZIT setzen. Der Pfad liefert ihn zwar auch, aber
# ein Bestands-Stand in einem anders benannten Verzeichnis wuerde sonst ein
# ZWEITES Projekt (eigene Volumes, eigene Labels) neben dem laufenden anlegen.
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT}
case "${role}" in
  app)
    # P-7b / F1: Origin-TLS ist der DEFAULT des App-Knotens. Deshalb wird das
    # Caddyfile IMMER als Caddyfile.origin installiert - die ACME-Variante ist
    # im Origin-Betrieb KEIN Rollen-Default: hinter der Cloudflare-Worker-Route
    # kann Let's Encrypt nicht validieren (http-01/tls-alpn-01 landen auf dem
    # Worker), Caddy laeuft dann in eine Retry-Schleife und liefert nie ein
    # Zertifikat (Live-Befund 2026-09-20: /opt/audiomonastry/certs leer und ACME-
    # Caddyfile deployt -> dauerhaft 522).
    mkdir -p /opt/audiomonastry/certs
    chmod 700 /opt/audiomonastry/certs
    cp scripts/hetzner/Caddyfile.origin Caddyfile
    if [ -n "\${ORIGIN_CERT:-}" ] && [ -n "\${ORIGIN_KEY:-}" ]; then
      umask 077
      printf '%s' "\${ORIGIN_CERT}" | base64 -d > /opt/audiomonastry/certs/origin.crt
      printf '%s' "\${ORIGIN_KEY}" | base64 -d > /opt/audiomonastry/certs/origin.key
      chmod 600 /opt/audiomonastry/certs/origin.crt /opt/audiomonastry/certs/origin.key
      # Pruefung VOR dem Caddy-Start: ein unlesbares Paar wuerde Caddy in eine
      # Restart-Schleife schicken, sichtbar erst im Container-Log.
      if command -v openssl >/dev/null 2>&1 && ! openssl x509 -noout -in /opt/audiomonastry/certs/origin.crt >/dev/null 2>&1; then
        echo "[portal] WARNUNG: certs/origin.crt ist kein lesbares X.509-Zertifikat - Caddy kann nicht starten." >&2
      else
        echo "[portal] Origin-Zertifikat installiert: certs/origin.crt + certs/origin.key (600)"
      fi
    else
      echo "[portal] FEHLER: ORIGIN_CERT/ORIGIN_KEY fehlen im Portal-Secret - app-1 kann kein Origin-TLS terminieren." >&2
      echo "[portal] Caddy startet mit Caddyfile.origin ohne Zertifikate -> Restart-Schleife." >&2
      echo "[portal] Betreiber-Schritte: docs/ORIGIN_TLS_DNS_RUNBOOK.md (Zertifikate nach /opt/audiomonastry/certs)." >&2
    fi
    docker compose -f docker-compose.hetzner.yml up -d caddy audiomonastry
    ;;
  sfu)
    # F6: ENABLE_SFU=1 + SFU_ANNOUNCED_IP (oeffentliche IP zur LAUFZEIT ermitteln)
    # + coturn als Service. Vorher stand hier nur
    #   echo "SFU_ANNOUNCED_IP=$(hostname -I | awk '{print $1}')" >> .env
    # - auf einem Knoten mit Hetzner-Privatnetz ist das die 10.x-Adresse, also
    # eine Adresse, die kein externer Browser erreichen kann; ENABLE_SFU blieb
    # ungesetzt und der Relay fehlte ganz. wire-rtc.sh kennt beide Werte, prueft
    # die IP und erzeugt die coturn-Konfiguration (runtime/coturn/turnserver.conf).
    if bash scripts/hetzner/wire-rtc.sh sfu; then
      docker compose -f docker-compose.hetzner.yml -f docker-compose.sfu.yml -f docker-compose.turn.yml up -d caddy audiomonastry coturn
    else
      echo "[portal] WARNUNG: SFU/TURN-Verdrahtung fehlgeschlagen (Grund oben) - Start OHNE coturn." >&2
      echo "[portal] Ohne Relay fehlen die turn:-Eintraege in /api/webrtc-config." >&2
      docker compose -f docker-compose.hetzner.yml -f docker-compose.sfu.yml up -d caddy audiomonastry
    fi
    ;;
  media|master)
    docker compose -f docker-compose.hetzner.yml up -d master-player
    ;;
  edge)
    # INFRA-HETZNER-006: NUR der Monitoring-Stack (explizite Service-Liste).
    # Ohne Liste startet die Basisdatei zusaetzlich caddy + audiomonastry +
    # master-player: 4672 MiB Speicher-Limits auf einem 4-GB-cx23.
    docker compose -f docker-compose.hetzner.yml -f docker-compose.monitoring.yml up -d ${MONITORING_SERVICES.join(' ')}
    ;;
  ai)
    # Rolle ai wird von der 4er-Flotte (app/sfu/media/edge) nicht mehr
    # vergeben - der Zweig ist tot, bleibt aber fuer den manuellen Aufruf des
    # stem-ai-Setups erhalten.
    cd services/stem-ai
    python3 -m venv .venv 2>/dev/null || { apt-get install -y -qq python3.12-venv; python3 -m venv .venv; }
    . .venv/bin/activate
    pip install --quiet -r requirements.txt || true
    cat > /etc/systemd/system/stem-ai.service <<'UNIT'
[Unit]
Description=audioMONASTRY stem-ai (Demucs CPU-Fallback)
After=network.target
[Service]
Type=simple
WorkingDirectory=/opt/audiomonastry/services/stem-ai
Environment=AI_DEVICE=cpu
ExecStart=/opt/audiomonastry/services/stem-ai/.venv/bin/uvicorn main:app --host 0.0.0.0 --port 8000
Restart=on-failure
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
    systemctl daemon-reload
    systemctl enable --now stem-ai || true
    ;;
esac
# Idle-Auto-Shutdown auf app-1 (PROD-P3-F9): der Timer fragt die App
# (GET /api/idle-signal auf dem App-Port); die Entscheidung faellt in der App.
# Ein Fehlschlag ist sichtbar - der Installer bricht mit Klartext ab, wenn auf
# dem Knoten kein Token erreichbar ist (dann waere der Timer strukturell blind).
if [ "${role}" = "app" ]; then
  bash /opt/audiomonastry/scripts/hetzner/install-idle-shutdown.sh \
    || echo "[portal] WARNUNG: Idle-Shutdown-Timer konnte auf dem App-Knoten nicht installiert werden (Grund oben)."
fi
${role === 'edge' && env.VAST_API_KEY ? `# Lifecycle-Worker der GPUs (Trockenlauf; scharf erst mit --apply)
install -d -m 700 /etc/audiomonastry-lifecycle
(umask 077; cat > /etc/audiomonastry-lifecycle/worker.env <<'ENVEOF'
${envFile(env, 'lifecycle')}
ENVEOF
)
bash /opt/audiomonastry/scripts/hetzner/install-vast-lifecycle-worker.sh \\
  || echo "[portal] WARNUNG: Lifecycle-Worker konnte auf edge-1 nicht installiert werden (Grund oben)."
` : ''}touch /root/.audiomonastry-bootstrap-done
`;
}

// ---------------------------------------------------------------------------
// Auth (signiertes Session-Cookie)
// ---------------------------------------------------------------------------
// P-3-Fix: Portal ist ohne ADMIN_PASSWORD/SESSION_SECRET nicht betriebsbereit.
function portalConfigProblems(env) {
  const problems = [];
  if (!env.ADMIN_USER || !env.ADMIN_PASSWORD || env.ADMIN_PASSWORD === 'change-me') {
    problems.push('ADMIN_USER/ADMIN_PASSWORD fehlt oder ist Platzhalter');
  }
  if (!env.SESSION_SECRET || env.SESSION_SECRET === 'change-me') {
    problems.push('SESSION_SECRET fehlt oder ist Platzhalter');
  }
  if (!env.HCLOUD_TOKEN) problems.push('HCLOUD_TOKEN fehlt');
  if (!env.STUDIO_ACCESS_TOKEN || env.STUDIO_ACCESS_TOKEN === 'change-me') {
    problems.push('STUDIO_ACCESS_TOKEN fehlt oder ist Platzhalter');
  }
  return problems;
}

async function hmacHex(env, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.SESSION_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Konstantzeit-Vergleich über HMAC-Digests (kein direktes Passwort-Equals). */
async function safeEqual(env, a, b) {
  const [ha, hb] = await Promise.all([hmacHex(env, String(a)), hmacHex(env, String(b))]);
  if (ha.length !== hb.length) return false;
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

async function makeSession(env, user) {
  const exp = Math.floor(Date.now() / 1000) + 86400;
  const payload = `${user}.${exp}`;
  const sig = await hmacHex(env, payload);
  return `${payload}.${sig}`;
}

async function checkSession(env, request) {
  const cookie = (request.headers.get('cookie') ?? '');
  const m = cookie.match(/(?:^|;\s*)portal=([^;]+)/);
  if (!m) return false;
  let parts;
  try { parts = decodeURIComponent(m[1]).split('.'); } catch { return false; }
  if (parts.length < 3) return false;
  const signature = parts.pop();
  const expires = parts.pop();
  const user = parts.join('.');
  if (!user) return false;
  const payload = `${user}.${expires}`;
  const exp = Number(expires);
  if (!Number.isFinite(exp) || Date.now() / 1000 > exp) return false;
  const expected = await hmacHex(env, payload);
  // Konstantzeit statt `===`: ein früh abbrechender Stringvergleich verrät über
  // die Antwortzeit, wie viele Hex-Zeichen einer gefälschten Signatur stimmen.
  return timingSafeHexEqual(expected, signature);
}

/** Konstantzeit-Vergleich zweier Hex-Strings gleicher Länge. */
function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function sessionCookie(env, session) {
  return `portal=${encodeURIComponent(session)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400; Secure`;
}

/**
 * SEC-P2-002: Kurzlebiges Studio-Session-Token statt des Master-Tokens.
 *
 * Vorher stand hier `env.STUDIO_ACCESS_TOKEN` im Cookie (24 h, ohne
 * serverseitige Ablauffrist) – ein erbeutetes Cookie war damit ein dauerhafter
 * Zugang (Befund F-1 in docs/SECURITY_COOKIES.md).
 *
 * Format/Ableitung ist identisch zum Server (`src/core/session/studioSession.ts`):
 * Signatur = HMAC-SHA256(SESSION_SECRET, `v1.<exp>`) als Hex.
 * Der Server prüft dasselbe mit seinem `SESSION_SECRET`.
 *
 * Rollout ist zweistufig und rückwärtskompatibel:
 *   1. Server: `SESSION_SECRET` setzen (gleicher Wert wie hier).
 *   2. Portal: `STUDIO_SESSION_MODE=session` setzen → ab dann kurzlebige Token.
 * Ohne Schritt 2 bleibt das Verhalten exakt wie vorher (Master-Token-Cookie),
 * ohne Schritt 1 würde der Server die Session-Token ablehnen (fail-closed) —
 * deshalb erst 1, dann 2.
 */
async function studioSessionToken(env) {
  const ttlS = Math.max(60, Number(env.STUDIO_SESSION_TTL_S) || 900);
  const exp = Math.floor(Date.now() / 1000) + ttlS;
  const signature = await hmacHex(env, `v1.${exp}`);
  return { token: `v1.${exp}.${signature}`, ttlS };
}

async function studioCookie(env) {
  const useSession = String(env.STUDIO_SESSION_MODE || '').trim().toLowerCase() === 'session';
  if (!useSession) {
    return `studio=${encodeURIComponent(env.STUDIO_ACCESS_TOKEN)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400; Secure`;
  }
  const { token, ttlS } = await studioSessionToken(env);
  return `studio=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ttlS}; Secure`;
}

// ---------------------------------------------------------------------------
// Commit-Paritaet / Staleness-Gate (PROD-P1-F4)
// ---------------------------------------------------------------------------
// Anlass (real gemessen am 2026-09-20): app-1 lief auf einem Image vom 18.09.,
// das Repo stand zwei Tage weiter (ae5e749). /api/health nannte nur
// `{"status":"ok","version":"1.210.001"}` - eine Version, die sich nicht mit
// jedem Commit aendert. Der Wake hielt die Flotte trotzdem fuer "ready".
//
// Dieses Gate vergleicht den ERWARTETEN Commit (Repo/Release) mit dem
// GEMELDETEN Stand der Flotte:
//   * Snapshot-Label `commit`  - beim Wake: welchen Stand bootet der Knoten?
//   * /api/health `commit`     - im Betrieb: welcher Stand dient? (beides aus F4
//     im Image gestempelt, siehe server/buildInfo.ts)
// "ready" gibt es nur, wenn Health UND Paritaet stimmen; eine Abweichung wird
// als state 'stale' zurueckgegeben und im Ladebildschirm laut angezeigt.
// Bewusst veraltet fahren: `allowStale` (Wake-Body / ?allowStale=1) bzw.
// `--allow-stale` in scripts/hetzner/fleet-preflight.sh.
//
// Erwarteter Commit, in dieser Reihenfolge:
//   1. Request (Wake-Body `expectedCommit`, Status-Query `?expected=`)
//   2. Worker-Variable `EXPECTED_COMMIT` (wrangler.toml, Betreiber-Pin)
// Ohne (1)/(2) ist die Paritaet NICHT pruefbar - das wird gemeldet, aber nicht
// als Abweichung behauptet (kein falscher Alarm, z. B. fuer vor F4 gebaute
// Images ohne commit-Feld).
const ENV_EXPECTED_COMMIT = 'EXPECTED_COMMIT';
const ENV_ALLOW_STALE = 'ALLOW_STALE';

/**
 * Commit-Angabe auf die Vergleichsform bringen (leer = nicht verwertbar).
 * Gleiche Regel wie `normalizeCommit` in server/buildInfo.ts und
 * `normalize_commit` in scripts/hetzner/lib/build-parity.sh.
 * @param {string|null|undefined} value
 * @returns {string} */
export function normalizeCommit(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || raw === 'unknown' || raw === 'dev' || raw === 'none' || raw === 'null') return '';
  return raw.slice(0, 40);
}

/** Zwei Commit-Angaben auf denselben Stand pruefen (kurzer trifft langen SHA).
 * @param {string|null|undefined} a
 * @param {string|null|undefined} b
 * @returns {boolean} */
export function sameCommit(a, b) {
  const left = normalizeCommit(a);
  const right = normalizeCommit(b);
  return Boolean(left) && Boolean(right) && (left.startsWith(right) || right.startsWith(left));
}

/**
 * Vergleichsregel (Spiegel von `compareCommits` in `server/buildInfo.ts` -
 * der Worker kann kein TypeScript importieren, beide Seiten muessen dieselbe
 * Antwort liefern; tests/portalWorkerStaleness.test.ts haelt das fest).
 *
 * Rueckgabe: { ok, checked, expected, actual, allowStale, source, message }
 *   checked=false -> es fehlt eine Seite; es wird KEINE Abweichung behauptet
 *   (ok=true) - "nicht pruefbar" darf keinen Alarm ausloesen.
 *
 * @param {{ expected?: (string|null), actual?: (string|null), source?: string, allowStale?: boolean }} [input]
 * @returns {{ ok: boolean, checked: boolean, expected: (string|null), actual: (string|null), allowStale: boolean, source: string, message: string }}
 */
export function commitParity({ expected, actual, source = 'health', allowStale = false } = {}) {
  const want = normalizeCommit(expected);
  const have = normalizeCommit(actual);
  if (!want) {
    return {
      ok: true,
      checked: false,
      expected: null,
      actual: have || null,
      allowStale,
      source,
      message: 'Kein erwarteter Commit gesetzt - Stand der Flotte nicht vergleichbar.',
    };
  }
  if (!have) {
    return {
      ok: true,
      checked: false,
      expected: want,
      actual: null,
      allowStale,
      source,
      message: `Flotte meldet keinen Commit (${source}) - erwartet ${want}, nicht pruefbar.`,
    };
  }
  const ok = sameCommit(want, have);
  return {
    ok,
    checked: true,
    expected: want,
    actual: have,
    allowStale,
    source,
    message: ok ? `Commit-Paritaet ok (${want}).` : `Flotte laeuft Stand ${have}, Repo ist ${want}.`,
  };
}

/** Erwarteter Commit aus Request bzw. Worker-Variable (1 schlaegt 2). */
function expectedCommitFrom(env, explicit) {
  const fromRequest = explicit === undefined || explicit === null ? '' : String(explicit).trim();
  return normalizeCommit(fromRequest !== '' ? fromRequest : env?.[ENV_EXPECTED_COMMIT]);
}

/** Bewusste Freigabe ("--allow-stale") aus Request bzw. Worker-Variable. */
function allowStaleFrom(env, explicit) {
  if (explicit === true || explicit === 1 || explicit === '1' || explicit === 'true') return true;
  const raw = String(env?.[ENV_ALLOW_STALE] ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
// F1: "ready" heisst ab jetzt "die App antwortet ueber die Domain mit JSON 200".
// Vorher galt JEDE 2xx-Antwort als bereit - auch die HTML-Seite, die die
// Cloudflare-Worker-Route im Fehlerfall ausliefert, haette den Ladebildschirm
// weitergeleitet (der Nutzer landet dann auf einer Fehlerseite statt im Studio).
const HEALTH_TIMEOUT_MS = 5000;

/** fetch mit Deadline (Bounded Wait) - Haenger duerfen den Status nicht blockieren. */
async function fetchWithDeadline(url, init, timeoutMs) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, controller ? { ...init, signal: controller.signal } : init);
    const text = await res.text();
    return { res, text };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Health-Check ueber die Domain (Host/SNI = Domain, Origin-Zertifikat) mit
 * resolveOverride auf den origin-Host - genau der Pfad, den der Browser nutzt.
 * Bereit ist nur: HTTP 200 UND ein JSON-Body mit `status: 'ok'`.
 */
async function appHealth() {
  const started = Date.now();
  try {
    const { res, text } = await fetchWithDeadline(
      `https://${PORTAL_DOMAIN}/api/health`,
      { cf: { resolveOverride: ORIGIN_HOST } },
      HEALTH_TIMEOUT_MS,
    );
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      /* kein JSON - z. B. HTML-Fehlerseite, 522-Seite oder Login-Redirect */
    }
    const ms = Date.now() - started;
    if (res.ok && body && (body.status === 'ok' || body.ok === true)) {
      // PROD-P1-F4: Commit und Build-Zeit kommen additiv mit - ohne sie ist
      // "laeuft die Flotte auf dem Repo-Stand?" nicht beantwortbar.
      return {
        ok: true,
        http: res.status,
        ms,
        version: body.version ?? null,
        commit: body.commit ?? null,
        buildTime: body.buildTime ?? null,
      };
    }
    const reason = body
      ? `HTTP ${res.status}, aber Body ohne status:"ok"`
      : `HTTP ${res.status} liefert kein JSON (HTML-Fehlerseite statt /api/health?)`;
    return { ok: false, http: res.status, ms, message: reason };
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - started,
      message: `keine Antwort auf https://${PORTAL_DOMAIN}/api/health (Timeout/522): ${String(err?.message ?? err)}`,
    };
  }
}

async function computeStatus(env, options = {}) {
  const servers = await fleetServers(env);
  const existing = Object.values(servers);
  if (existing.length === 0) return { state: 'off', created: 0, total: FLEET.length };

  const app = servers['audiomonastry-app-1'];
  const running = existing.filter((s) => s.status === 'running').length;
  // PROD-P1-F4: erwarteter Commit + bewusste Freigabe je Aufruf (Request schlaegt
  // Worker-Variable). Ohne Erwartung bleibt alles wie vorher.
  const expectedCommit = expectedCommitFrom(env, options.expectedCommit);
  const allowStale = allowStaleFrom(env, options.allowStale);

  if (app && app.status === 'running') {
    const ip = app.public_net?.ipv4?.ip;
    if (ip) {
      // Health zuerst: im Normalfall (bereit) kostet der Status keinen
      // Cloudflare-Aufruf. Erst wenn die Domain NICHT bereit ist, wird die
      // origin-DNS schreibfrei diagnostiziert und als Grund mitgeliefert.
      const health = await appHealth();
      if (health.ok) {
        // PROD-P1-F4: Health ist die eine Haelfte, die Commit-Paritaet die
        // andere. Eine Abweichung wird NICHT als "ready" verkauft - der
        // Ladebildschirm bleibt stehen und nennt beide Staende.
        const parity = commitParity({
          expected: expectedCommit,
          actual: health.commit,
          source: 'health',
          allowStale,
        });
        const common = {
          created: existing.length,
          total: FLEET.length,
          running,
          appIp: ip,
          expectedCommit: expectedCommit || null,
          allowStale,
          url: '/',
          health,
          parity,
        };
        if (parity.checked && !parity.ok && !allowStale) {
          return { ...common, state: 'stale', stale: true };
        }
        return { ...common, state: 'ready', stale: parity.checked ? !parity.ok : false };
      }
      const dns = await cachedOriginDiagnosis(env, ip);
      return {
        state: 'starting-app',
        created: existing.length,
        total: FLEET.length,
        running,
        appIp: ip,
        healthError: health.message,
        dns,
        // Ein Feld mit Klartextgrund fuer den Ladebildschirm (F1): enthaelt den
        // Cloudflare-Fehlercode, wenn die Verdrahtung fehlt.
        wiringError: dns.ok ? null : `${dns.message}${dns.hint ? ` - ${dns.hint}` : ''}`,
      };
    }
    return { state: 'starting-app', created: existing.length, total: FLEET.length, running };
  }

  return {
    state: 'creating',
    created: existing.length,
    total: FLEET.length,
    running,
    states: existing.map((s) => `${s.name}:${s.status}`),
  };
}

// ---------------------------------------------------------------------------
// Fleet-Aktionen
// ---------------------------------------------------------------------------
async function startFleet(env, options = {}) {
  const servers = await fleetServers(env);
  // PROD-P1-F4: Das Wake-Gate kennt den erwarteten Stand nur, wenn der Aufrufer
  // (fleet-preflight.sh / Portal-Body) oder die Worker-Variable EXPECTED_COMMIT
  // ihn nennt. Ohne Erwartung bleibt der Start wie bisher moeglich - /api/status
  // meldet die Paritaet dann als "nicht pruefbar" statt sie zu behaupten.
  const expectedCommit = expectedCommitFrom(env, options.expectedCommit);
  const allowStale = allowStaleFrom(env, options.allowStale);
  if (Object.keys(servers).length > 0) {
    return {
      started: false,
      message: 'Flotte existiert bereits.',
      expectedCommit: expectedCommit || null,
      allowStale,
    };
  }

  const sshKeyId = await ensureSshKey(env);
  const { ips: cfIps, error: cfError } = await cloudflareIpRangesDetailed();
  // FAIL-CLOSED (Betreiberentscheid 2026-09-22, Punkt a): eine Flotte, die ohne
  // Cloudflare-Liste startet, bekommt die app-Firewall OHNE 80/443 - der Origin
  // bleibt zu. Das wird laut gemeldet, statt still eine offene Firewall zu bauen.
  const cfFailClosed = appHttpFailClosedReason(cfIps, cfError);
  if (cfFailClosed) console.error(`[portal] FAIL-CLOSED beim Flottenstart: ${cfFailClosed}`);
  const snapshots = await listSnapshots(env);
  const created = [];
  const usedSnapshots = {};
  const fallbackRoles = [];
  const failed = [];
  // INFRA-HETZNER-007: die tatsaechlich verwendeten Typen je Rolle mitschicken -
  // so ist im Wake-Ergebnis belegbar, welcher Typ (Fallback oder Override) lief.
  const types = Object.fromEntries(FLEET.map((f) => [f.role, fleetServerType(env, f.role)]));

  for (const item of FLEET) {
    const fwName = `audiomonastry-${item.role}`;
    const fwId = await ensureFirewall(env, fwName, firewallRules(item.role, item.role === 'app' ? cfIps : []));
    // INFRA-HETZNER-007: Typ je Rolle aus FLEET_TYPE_<ROLLE> (Fallback = Tabelle).
    const serverType = fleetServerType(env, item.role);
    // OPS-Snapshot: zuerst das Rollen-Snapshot-Image verwenden (schneller
    // Start, kein cloud-init-Bootstrap). Fallback: Basis-Image + cloud-init.
    const snap = env.PORTAL_FRESH_BOOTSTRAP === '1' ? null : findSnapshot(snapshots, item.role);
    const payload = {
      name: item.name,
      server_type: serverType,
      image: snap ? snap.id : IMAGE,
      location: LOCATION,
      firewalls: fwId ? [{ firewall: fwId }] : [],
      labels: { app: 'audioMONASTRY', 'managed-by': 'portal-worker', role: item.role },
    };
    if (snap) {
      usedSnapshots[item.role] = {
        image: snap.id,
        description: snap.description ?? snap.name ?? '',
        // PROD-P1-F4: Das Snapshot-Label aus POST /api/refresh-snapshots nennt
        // den Commit, der im Image steckt. Beim Wake ist das der einzige
        // verfuegbare Stand (der Container bootet noch) - Grundlage des Gates.
        commit: normalizeCommit(snap.labels?.commit) || null,
      };
    } else {
      payload.user_data = userData(env, item.role);
      fallbackRoles.push(item.role);
    }
    if (sshKeyId) payload.ssh_keys = [sshKeyId];
    const result = await hzPost(env, '/servers', payload);
    if (result.server?.id) {
      created.push(item.name);
    } else {
      failed.push({
        name: item.name,
        role: item.role,
        error: result.error?.message ?? result.message ?? null,
        http: result.__http ?? (result.error ? (result.error.code ?? null) : null),
      });
    }
  }

  // FLEET-WIRING: Auf die app-1-IP warten (bis ~30 s), dann DNS + Firewalls
  // synchronisieren (master/ai-Ports, origin-DNS, app-Firewall).
  //
  // LIVE-BEFUND 2026-09-18: das Ergebnis wurde nur ins Worker-Log geschrieben
  // (`console.warn`). Starb die DNS-Verdrahtung (abgelaufener Cloudflare-Token),
  // blieb das Portal dauerhaft in 'starting-app' mit HTTP 522 - ohne jeden Hinweis
  // fuer den Betreiber; genau daran ist ein Live-Wake gescheitert. Jetzt wird das
  // Ergebnis zurueckgegeben und im Ladebildschirm sichtbar gemacht.
  let wiring = null;
  if (created.length === FLEET.length) {
    try {
      let appIp = '';
      for (let i = 0; i < 15 && !appIp; i++) {
        const m = await fleetServers(env);
        appIp = m['audiomonastry-app-1']?.public_net?.ipv4?.ip ?? '';
        if (!appIp) await new Promise((r) => setTimeout(r, 2000));
      }
      const appFirewall = await syncAppFirewall(env);
      const dns = appIp
        ? await syncOriginDns(env, appIp)
        : { ok: false, code: 'no-app-ip', message: 'app-1 hat noch keine IP.' };
      const ports = await openFleetPorts(env);
      const serviceDns = env.PORTAL_SERVICE_DNS === '1'
        ? await syncServiceDns(env, await fleetServers(env)) : { ok: true, disabled: true };
      // F1: ok + Klartextgrund auf oberster Ebene - so sieht der Betreiber im
      // Wake-Ergebnis sofort, WELCHER Teil der Verdrahtung fehlt.
      // F6: dazu der RTC-Zustand (SFU-Adresse + TURN), ebenfalls mit Klartext.
      const rtc = rtcEnvWiring(env);
      wiring = { appIp, appFirewall, dns, ports, rtc, serviceDns, ...wiringSummary({ appFirewall, dns, ports }) };
      wiring.ok = wiring.ok && serviceDns.ok;
      if (!dns.ok) console.warn('[portal] fleet-wiring: DNS nicht gesetzt –', dns.message);
      if (!rtc.ok) console.warn('[portal] fleet-wiring: RTC (SFU/TURN) unvollstaendig –', rtc.problems.join(' | '));
    } catch (e) {
      wiring = { ok: false, error: String(e?.message ?? e), appFirewall: null, dns: null, ports: null };
      console.warn('[portal] fleet-wiring:', e?.message ?? e);
    }
  }

  // PROD-P1-F4: Wake-Gate. Beim Start ist /api/health noch nicht erreichbar
  // (der Container bootet), deshalb wird hier der SNAPSHOT-Stand geprueft - das
  // ist genau der Stand, der gleich dienen wird. Kaltstart ohne Snapshot oder
  // Snapshots ohne Label liefern "nicht pruefbar" (checked=false); der laufende
  // Betrieb wird dann ueber /api/status (Health-Commit) geprueft.
  const appSnapshotCommit = usedSnapshots?.app?.commit ?? null;
  const parity = commitParity({ expected: expectedCommit, actual: appSnapshotCommit, source: 'snapshot', allowStale });
  const staleRoles = expectedCommit
    ? Object.entries(usedSnapshots)
        .filter(([, snap]) => snap.commit && !sameCommit(snap.commit, expectedCommit))
        .map(([role, snap]) => `${role}:${snap.commit}`)
    : [];
  if (staleRoles.length > 0) {
    // Laut ins Worker-Log - ein veralteter Snapshot-Start war bisher nur an
    // fehlenden Features zu merken (Live-Befund 2026-09-20).
    console.warn(`[portal] STALE-Flotte: ${parity.message} (Snapshots: ${staleRoles.join(', ')})`);
  }

  return {
    started: true,
    created,
    types,
    usedSnapshots,
    fallbackRoles,
    failed,
    wiring,
    // FIX F2: R2-Konfiguration des Wakes sichtbar machen. Widerspricht sich das
    // Portal-Secret (zwei Schreibweisen mit verschiedenen Werten), ist DAS die
    // Ursache eines späteren `SignatureDoesNotMatch` auf app-1 – und nicht erst
    // im Log der Flotte zu finden.
    r2: r2Summary(env),
    expectedCommit: expectedCommit || null,
    allowStale,
    parity,
    staleRoles,
  };
}

/**
 * Zusammenfassung der R2-Rollen-Konfiguration für das Wake-Ergebnis.
 * Enthält nur Namen/Anzahl, niemals Werte.
 */
export function r2Summary(env) {
  const cfg = portalR2Config(env);
  const deviationCount = cfg.deviation.length;
  if (deviationCount > 0) {
    const details = cfg.deviation
      .map((d) => `${d.field}: benutzt ${d.chosen} (weitere gesetzt: ${d.names.join(', ')})`)
      .join('; ');
    console.error(`[portal] R2-KONFIGURATIONSFEHLER: widersprüchliche Quellen im Portal-Secret – ${details}`);
  }
  return {
    configured: cfg.configured,
    source: cfg.source || '(keine R2-Variablen im Portal-Secret)',
    deviationCount,
    ok: cfg.configured && deviationCount === 0,
    message: deviationCount > 0
      ? `R2-Zugangsdaten widersprechen sich im Portal-Secret – app-1 bekommt sonst ein falsches Paar (SignatureDoesNotMatch). Betroffen: ${cfg.deviation.map((d) => d.field).join(', ')}.`
      : cfg.configured
        ? ''
        : 'Keine (vollständigen) R2-Zugangsdaten im Portal-Secret – app-1 startet ohne Cloud-Speicher (localhost/OPFS).',
  };
}

/**
 * Öffnet die Flotten-Service-Ports (master-player 8000, stem-ai 8000)
 * für die app-1-IP.
 *
 * ZWEI SCHREIBER, DIESELBEN REGELN: genau diese Ports/Quellen pflegt auch
 * `scripts/hetzner/firewall-ensure.py` (CONTRACT) – dort als Abgleich im
 * Flottenstart (Schritt 3/9).
 *
 * BETREIBERENTSCHEID 2026-09-22 (Punkt b - die Politik von firewall-ensure.py
 * ist der Vertrag, SSOT PROD-P2-PORTAL-DRIFT):
 *   * MERGEN statt Ersetzen: die app-1-IP wird in die VORHANDENE Quellliste
 *     aufgenommen. Eine fuer `0.0.0.0/0` bzw. `::/0` offene Regel bleibt
 *     unangetastet - hier passiert nichts (kein Verengen).
 *   * `description` und alle uebrigen Felder einer Regel bleiben erhalten.
 *     Vorher entfernte der Filter den Port und baute ihn mit genau EINER Quelle
 *     neu - die Beschreibung ging dabei verloren.
 *   * Punkt c: KEIN Schreibaufruf, wenn der Zielzustand schon erreicht ist
 *     (der zweite Aufruf ist damit ein echter No-Op).
 *   * Fehlt eine Regel, wird das LAUT gemeldet; angelegt wird sie nur mit der
 *     GEMESSENEN app-1-IP (nie 0.0.0.0/0, nie geraten). Ohne app-1-IP bricht der
 *     Pfad ab und meldet - provision.py legt nur 22/80/443/ICMP an, die
 *     Cross-Node-Ports setzt genau dieser Verdrahtungs-Pfad
 *     (firewall-ensure.py legt bewusst keine Regeln an).
 *   * Der Aufrufer ist /api/wake bzw. /api/wire-fleet; die Reihenfolge dort ist
 *     syncAppFirewall -> syncOriginDns -> openFleetPorts (dieser Pfad fasst die
 *     app-Firewall NICHT an).
 */
async function openFleetPorts(env) {
  const servers = await fleetServers(env);
  const appIp = servers[`${NAME_PREFIX}app-1`]?.public_net?.ipv4?.ip ?? '';
  if (!appIp) return { ok: false, message: 'app-1 hat noch keine IP.' };

  const portsByRole = {
    [`${NAME_PREFIX}master`]: ['8000'],
    [`${NAME_PREFIX}ai`]: ['8000'],
  };
  const list = await hzGet(env, '/firewalls?per_page=100');
  const updated = {};
  const unchanged = {};
  const notes = [];
  let failed = 0;
  for (const fw of list.firewalls ?? []) {
    const ports = portsByRole[fw.name];
    if (!ports || ports.length === 0) continue;
    // MERGEN (sources: 'merge') + offene Regel unangetastet lassen (skipOpen):
    // die Politik von firewall-ensure.py ist der Vertrag (Betreiberentscheid b).
    const target = mergeRules(fw.rules ?? [], ports.map((port) => ({
      direction: 'in',
      protocol: 'tcp',
      port,
      source_ips: [`${appIp}/32`],
    })), { sources: 'merge', skipOpen: true });
    if (target.notes.length > 0) {
      // Laut melden: fehlende Regel bzw. bewusst offen gelassene Regel.
      notes.push({ firewall: fw.name, notes: target.notes });
      console.warn(`[portal] Flotten-Ports ${fw.name}: ${target.notes.join(' | ')}`);
    }
    if (!target.changed) {
      // Zielzustand schon erreicht: KEIN Schreibaufruf (Betreiberentscheid c).
      unchanged[fw.name] = 'unchanged';
      continue;
    }
    const result = await hz(env, 'POST', `/firewalls/${fw.id}/actions/set_rules`, { rules: target.rules });
    const ok = Array.isArray(result.actions) && result.actions.length > 0;
    if (!ok) failed += 1;
    updated[fw.name] = ok ? 'ok' : { ok: false, raw: result };
  }

  // Debug-/Betriebssicht: Regeln + Server-Zuordnung zurückgeben.
  const after = await hzGet(env, '/firewalls?per_page=100');
  const detail = {};
  for (const fw of after.firewalls ?? []) {
    detail[fw.name] = {
      applied_to: (fw.applied_to ?? []).map((a) => a.server?.id ?? a.label_selector?.selector ?? '?'),
      rules: (fw.rules ?? []).map((r) => `${r.direction}/${r.protocol}/${r.port}→${(r.source_ips ?? []).join(',')}`),
    };
  }
  return {
    ok: failed === 0,
    updated,
    unchanged,
    appIp,
    notes,
    detail,
  };
}

// ---------------------------------------------------------------------------
// Stop-Pfad: Snapshot VOR dem Loeschen (INFRA-HETZNER-008)
// ---------------------------------------------------------------------------
// Vorher loeschte stopFleet() die Server ohne Sicherung - ein Stop (oder der
// Auto-Stop-Cron) war damit unwiederbringlich, waehrend der CLI-Pfad
// (scripts/hetzner/lifecycle.sh) schon immer einen Snapshot zog. Jetzt gilt fuer
// BEIDE Pfade dieselbe Regel: erst Snapshot, dann loeschen - und nur loeschen,
// wenn der Snapshot nachweislich fertig ist (sonst laeuft der Server weiter; das
// wird laut gemeldet statt still Daten zu verlieren). Die Snapshots sind
// gleichzeitig der schnelle Start-Pfad des naechsten Wake (findSnapshot()).
//
// Rolle eines Servers: Label des Portal-Workers; ohne Label wird sie aus dem
// kanonischen Namen abgeleitet (Praefix + app|sfu|ai|master|edge).
function serverRole(server) {
  const label = String(server?.labels?.role ?? '').trim();
  if (label) return label;
  const name = String(server?.name ?? '');
  const match = name.match(new RegExp(`^${NAME_PREFIX}(app|sfu|media|edge)(?![a-z])`));
  return match ? match[1] : null;
}

/** Action-Status bis `deadline` pollen (Hetzner: running|success|error). */
async function waitForAction(env, actionId, deadline) {
  // Bewusst begrenzt: der Stop-Pfad wird auch aus dem Cron aufgerufen, ein
  // unbegrenztes Warten wuerde den Lauf dort abschneiden (Worker-Wall-Clock).
  // 45 s: der Free-Plan erlaubt 50 Aufrufe je Lauf. Mit 5 s brach der Lauf nach gut drei
  // Minuten ab, löschte nichts und legte beim nächsten Cron neue Snapshots an.
  const pollMs = Number(env.SNAPSHOT_POLL_MS ?? 45_000);
  for (;;) {
    const data = await hzGet(env, `/actions/${actionId}`);
    const status = String(data?.action?.status ?? 'unknown');
    if (status === 'success' || status === 'error') return status;
    if (data?.__http) return `http-${data.__http}`;
    // Deadline erreicht: Abbruch (der Snapshot laeuft serverseitig weiter) -
    // geloescht wird dann NICHT.
    if (Date.now() + pollMs > deadline) return 'timeout';
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** Snapshot je Server anlegen und auf Abschluss warten (Budget: `env`-Sekunden). */
async function snapshotFleet(env) {
  const servers = await fleetServers(env);
  const list = Object.values(servers);
  const budgetMs = Number(env.STOP_SNAPSHOT_TIMEOUT_S ?? 600) * 1000;
  const entries = [];
  for (const server of list) {
    const role = serverRole(server);
    if (!role) {
      entries.push({ server: server.name, role: null, action: null, ok: false, error: 'keine Rolle ermittelbar' });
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
    entry.status = status;
    entry.ok = status === 'success';
    if (!entry.ok) entry.error = entry.error ?? `Snapshot-Status ${status}`;
  }
  return { entries, budgetS: budgetMs / 1000 };
}

async function stopFleet(env) {
  const servers = await fleetServers(env);
  const list = Object.values(servers);

  // 1. Snapshots anlegen und bestaetigen lassen (INFRA-HETZNER-008).
  const { entries: snapshots, budgetS } = await snapshotFleet(env);
  const snapByServer = new Map(snapshots.map((s) => [s.server, s]));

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
    await hzDelete(env, `/servers/${s.id}`);
    deleted.push(s.name);
  }

  // 3. Floating-IPs nur loeschen, wenn wirklich KEIN Server uebrig ist - sonst
  //    zeigt die DNS auf eine IP, die noch von einem laufenden Knoten genutzt wird.
  const fipDeleted = [];
  if (skipped.length === 0) {
    const fips = await hzGet(env, '/floating_ips?per_page=100');
    for (const fip of fips.floating_ips ?? []) {
      if (fip.name !== 'audiomonastry-floating' && String(fip.labels?.app ?? '').toLowerCase() !== 'audiomonastry') continue;
      await hzDelete(env, `/floating_ips/${fip.id}`);
      fipDeleted.push(fip.name ?? fip.ip);
    }
    // Die Adressen gehören jetzt niemandem: der nächste Besitzer könnte sonst ein Zertifikat für die
    // Domain holen. wire-dns.py legt die Records beim nächsten Flottenstart neu an.
    if (deleted.length > 0) {
      for (const name of ['@', 'www', 'sfu', 'master']) await hzDelete(env, `/zones/${env.APP_DOMAIN || 'audiomonastry.de'}/rrsets/${name}/A`);
    }
  }

  // 4. Retention wie im CLI-Pfad: letzten SNAPSHOT_RETENTION je Rolle behalten.
  const pruned = await pruneSnapshots(env);
  return {
    deleted,
    fipDeleted,
    skipped,
    snapshots,
    pruned,
    retention: {
      keepPerRole: SNAPSHOT_RETENTION,
      snapshotTimeoutS: budgetS,
      hint: 'Stop zieht je Knoten einen Snapshot und behaelt die letzten 2 je Rolle.',
    },
  };
}

// ---------------------------------------------------------------------------
// HTML (Login + Ladebildschirm mit großer Zeit)
// ---------------------------------------------------------------------------
const PAGE_HTML = `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>audioMONASTRY · Studio starten</title>
<style>
  :root { --bg:#050607; --teal:#14b8c9; --cyan:#22d3ee; --fuchsia:#d946ef; --edge:rgba(255,255,255,0.08); }
  * { box-sizing:border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         background:radial-gradient(1000px 500px at 50% -10%, #0c1116 0%, #050607 60%);
         color:#e8eaed; font-family:ui-monospace, SFMono-Regular, Menlo, monospace; }
  .card { width:min(560px, 92vw); background:rgba(15,17,20,0.9); border:1px solid var(--edge);
          border-radius:1rem; padding:2rem; text-align:center; box-shadow:0 30px 80px -30px rgba(0,0,0,0.9); }
  h1 { font-size:1.4rem; letter-spacing:0.25em; color:#fff; margin:0 0 .4rem; }
  .sub { font-size:0.65rem; letter-spacing:0.3em; color:#6b7280; text-transform:uppercase; }
  .timer { font-size:4.5rem; font-weight:900; color:var(--cyan); letter-spacing:0.05em;
           text-shadow:0 0 30px rgba(34,211,238,0.45); margin:1.2rem 0; font-variant-numeric:tabular-nums; }
  .steps { text-align:left; margin:1.2rem auto 0; max-width:420px; }
  .step { display:flex; align-items:center; gap:0.6rem; padding:0.5rem 0; border-bottom:1px solid rgba(255,255,255,0.04);
          font-size:0.75rem; color:#9ca3af; }
  .step .dot { width:8px; height:8px; border-radius:50%; background:#374151; flex:none; }
  .step.done { color:#6ee7b7; } .step.done .dot { background:#34d399; box-shadow:0 0 8px #34d39988; }
  .step.active { color:#67e8f9; } .step.active .dot { background:var(--cyan); animation:pulse 1s infinite; }
  @keyframes pulse { 50% { box-shadow:0 0 12px var(--cyan); } }
  input { width:100%; padding:0.8rem; margin:0.5rem 0; background:#0b0d0f; border:1px solid var(--edge);
          border-radius:0.6rem; color:#fff; font:inherit; text-align:center; }
  input:focus { outline:2px solid var(--cyan); }
  button { width:100%; margin-top:1rem; padding:0.9rem; border-radius:0.6rem; border:1px solid rgba(34,211,238,0.5);
           background:rgba(34,211,238,0.12); color:#a5f3fc; font:inherit; font-weight:700; letter-spacing:0.2em;
           cursor:pointer; transition:all .2s; }
  button:hover { background:rgba(34,211,238,0.25); }
  .err { color:#fca5a5; font-size:0.7rem; min-height:1rem; margin-top:.5rem; }
  .hint { font-size:0.6rem; color:#4b5563; margin-top:1rem; }
</style>
</head>
<body>
<div class="card">
  <h1>AUDIO MONASTRY</h1>
  <div class="sub">Studio · Flotten-Start</div>

  <!-- Login -->
  <div id="login">
    <input id="user" type="text" placeholder="Admin-User" autocomplete="username" />
    <input id="pass" type="password" placeholder="Passwort" autocomplete="current-password" />
    <button id="loginBtn">ANMELDEN &amp; STARTEN</button>
    <div class="err" id="err"></div>
    <div class="hint">Nach dem Login wird die Hetzner-Flotte automatisch hochgefahren.</div>
  </div>

  <!-- Ladebildschirm -->
  <div id="loading" style="display:none">
    <div class="sub">Das Studio wird hochgefahren</div>
    <div class="timer" id="timer">00:00</div>
    <div class="steps" id="steps"></div>
    <div class="err" id="loadErr"></div>
    <div class="hint">Die Seite leitet dich automatisch weiter, sobald alles bereit ist.</div>
  </div>
</div>

<script>
const $ = (id) => document.getElementById(id);
const startedAt = Date.now();

function fmt(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60), r = s % 60;
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
}
setInterval(() => { $('timer').textContent = fmt(Date.now() - startedAt); }, 500);

const STEPS = [
  ['server', 'Hetzner-Server erstellen (n/5)'],
  ['docker', 'Docker + System-Tuning installieren'],
  ['deploy', 'Repo klonen + Rollen deployen (app/sfu/ai/master/edge)'],
  ['app', 'App starten + Health-Check'],
  ['ready', 'Studio bereit – Weiterleitung'],
];

function renderSteps(status) {
  const steps = $('steps');
  steps.innerHTML = '';
  STEPS.forEach(([key, label], i) => {
    const d = document.createElement('div');
    d.className = 'step';
    let state = 'pending';
    if (status.state === 'ready') state = 'done';
    else if (status.state === 'starting-app' && key !== 'ready') state = 'done';
    else if (status.state === 'starting-app' && key === 'ready') state = 'active';
    else if (status.state === 'stale') {
      // PROD-P1-F4: Health ist da, aber die Flotte laeuft auf einem anderen
      // Commit als das Repo. Kein Weiterleiten - der Betreiber muss neu
      // deployen (oder bewusst mit --allow-stale starten).
      state = key === 'ready' ? 'active' : 'done';
      if (key === 'ready') label = 'Stand veraltet – Neu-Deploy noetig';
    }
    else if (status.state === 'creating') {
      if (key === 'server') state = 'active';
      if (i === 0) label = 'Hetzner-Server erstellen (' + (status.created ?? 0) + '/' + (status.total ?? 5) + ')';
    }
    if (state === 'done') { d.classList.add('done'); label = '✓ ' + label; }
    if (state === 'active') { d.classList.add('active'); label = '▶ ' + label; }
    d.innerHTML = '<span class="dot"></span>' + label;
    steps.appendChild(d);
  });
}

// PROD-P1-F4: Der erwartete Commit kommt aus der Wake-Antwort (bzw. aus der
// Worker-Variable EXPECTED_COMMIT) und wird bei jedem Poll mitgeschickt - nur so
// kann der Server "Flotte laeuft Stand X, Repo ist Y" melden.
let expectedCommit = '';

function statusUrl() {
  return expectedCommit ? '/api/status?expected=' + encodeURIComponent(expectedCommit) : '/api/status';
}

async function poll() {
  try {
    const res = await fetch(statusUrl());
    const status = await res.json();
    if (status.state === 'off') {
      $('login').style.display = '';
      $('loading').style.display = 'none';
      return;
    }
    $('login').style.display = 'none';
    $('loading').style.display = '';
    renderSteps(status);
    if (status.parity && status.parity.expected) expectedCommit = status.parity.expected;
    // F1: einen Verdrahtungsfehler (z. B. origin-DNS/Cloudflare-Token) im
    // Klartext anzeigen - sonst haengt der Ladebildschirm ohne Grund.
    if (status.wiringError) $('loadErr').textContent = '⚠️ ' + status.wiringError;
    if (status.state === 'stale') {
      $('loadErr').textContent = '⏸ ' + (status.parity && status.parity.message
        ? status.parity.message
        : 'Die Flotte laeuft auf einem anderen Stand als das Repo.') +
        ' Bitte neu deployen (scripts/hetzner/fleet-preflight.sh apply) - oder bewusst mit --allow-stale starten.';
      setTimeout(poll, 4000);
      return;
    }
    if (status.state === 'ready') {
      if (status.stale) {
        // Bewusst freigegeben (allow-stale): weiterleiten, aber sichtbar.
        $('loadErr').textContent = '⚠️ ' + (status.parity && status.parity.message ? status.parity.message : 'Stand abweichend') + ' (bewusst erlaubt)';
      } else if (status.parity && status.parity.checked === false && status.parity.message) {
        $('loadErr').textContent = '⚠️ ' + status.parity.message;
      } else {
        $('loadErr').textContent = '✓ Bereit – Weiterleitung …';
      }
      setTimeout(() => { location.href = '/'; }, 1200);
      return;
    }
    setTimeout(poll, 4000);
  } catch (e) {
    $('loadErr').textContent = 'Status nicht erreichbar – erneut …';
    setTimeout(poll, 4000);
  }
}

$('loginBtn').onclick = async () => {
  $('err').textContent = '';
  const res = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: $('user').value, pass: $('pass').value }),
  });
  const data = await res.json();
  if (!res.ok) { $('err').textContent = data.error || 'Login fehlgeschlagen'; return; }
  const wake = await fetch('/api/wake', { method: 'POST' });
  const wd = await wake.json();
  if (!wake.ok) { $('err').textContent = wd.error || 'Start fehlgeschlagen'; return; }
  // PROD-P1-F4: erwarteten Stand merken und die Commit-Paritaet des Wake laut
  // anzeigen (Snapshot-Label vs. Repo) - das ist der Stand, der gleich bootet.
  if (wd.expectedCommit) expectedCommit = wd.expectedCommit;
  // Verdrahtung (Firewall/DNS/Ports) sichtbar machen: ohne DNS bleibt der
  // Health-Check ueber die Domain bei 522 stehen und der Start wirkt "haengend".
  if (wd.wiring && wd.wiring.dns && wd.wiring.dns.ok === false) {
    $('loadErr').textContent = 'Achtung: Domain-Verdrahtung fehlgeschlagen – ' + (wd.wiring.dns.message || 'unbekannt');
  }
  if (wd.parity && wd.parity.checked && wd.parity.ok === false) {
    const hint = wd.allowStale ? ' (bewusst erlaubt: allow-stale)' : ' - bitte neu deployen, der Stand ist veraltet.';
    $('loadErr').textContent = '⚠️ ' + wd.parity.message + hint;
  }
  // FIX F2: R2-Konfiguration des Wakes im Ladebildschirm sichtbar machen.
  // Vorher fiel ein falsches Schluesselpaar erst als Log-Flut auf app-1 auf
  // (SignatureDoesNotMatch im Autosave) - nie dort, wo gestartet wurde.
  if (wd.r2 && wd.r2.ok === false && wd.r2.message) {
    $('loadErr').textContent = '⚠️ ' + wd.r2.message;
  }
  $('login').style.display = 'none';
  $('loading').style.display = '';
  renderSteps({ state: 'creating', created: 0, total: 5 });
  poll();
};

poll();
</script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === 'www.audiomonastry.de') {
      return Response.redirect('https://audiomonastry.de' + url.pathname + url.search, 308);
    }

    // P-3-Fix: ohne Konfiguration sofort 503 (kein offener Wake-Pfad).
    const configProblems = portalConfigProblems(env);
    if (configProblems.length > 0) {
      return json({ error: 'Portal nicht konfiguriert: ' + configProblems.join('; ') }, 503);
    }

    // API-Routen
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/login' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const user = String(body.user ?? '');
        const pass = String(body.pass ?? '');
        if (!user || !pass) return json({ error: 'Login fehlgeschlagen' }, 401);
        const userOk = await safeEqual(env, user, env.ADMIN_USER);
        const passOk = await safeEqual(env, pass, env.ADMIN_PASSWORD);
        if (!userOk || !passOk) return json({ error: 'Login fehlgeschlagen' }, 401);
        const session = await makeSession(env, user);
        const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
        headers.append('set-cookie', sessionCookie(env, session));
        headers.append('set-cookie', await studioCookie(env));
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      }

      if (url.pathname === '/api/wake' && request.method === 'POST') {
        if (!(await checkSession(env, request))) return json({ error: 'nicht eingeloggt' }, 401);
        // PROD-P1-F4: Der Wake nimmt den erwarteten Commit mit (`expectedCommit`)
        // und optional die bewusste Freigabe (`allowStale`) - fleet-preflight.sh
        // schickt beides, die Portal-Seite kann es aus der Worker-Variable
        // EXPECTED_COMMIT bekommen. Das Ergebnis enthaelt die Paritaetspruefung
        // gegen die Snapshot-Labels (laut, siehe startFleet).
        const body = await request.json().catch(() => ({}));
        const result = await startFleet(env, {
          expectedCommit: body?.expectedCommit,
          allowStale: body?.allowStale,
        });
        if (result.staleRoles?.length > 0 && !result.allowStale) {
          console.warn(`[portal] Wake startet eine veraltete Flotte: ${result.parity?.message ?? ''}`);
        }
        return json(result);
      }

      if (url.pathname === '/api/status') {
        if (!(await checkSession(env, request))) return json({ state: 'off', locked: true });
        // Erwarteter Commit aus der Abfrage (Portal-Ladebildschirm traegt ihn
        // aus der Wake-Antwort weiter) oder aus EXPECTED_COMMIT.
        return json(await computeStatus(env, {
          expectedCommit: url.searchParams.get('expected'),
          allowStale: url.searchParams.get('allowStale'),
        }));
      }

      if (url.pathname === '/api/stop' && request.method === 'POST') {
        if (!(await checkSession(env, request))) return json({ error: 'nicht eingeloggt' }, 401);
        // Zuerst die GPUs: sie kosten am meisten, und mit edge-1 verschwindet der Lifecycle-Worker.
        // Danach noch einmal: bis edge-1 weg ist, kann er bei laufender App nachmieten.
        const sweep = () => destroyOwnedGpus(env).catch((e) => ({ deleted: 0, left: null, error: e.message }));
        const first = await sweep();
        const stopped = await stopFleet(env);
        const last = await sweep();
        return json({ ...stopped, gpus: { ...last, deleted: first.deleted + last.deleted } });
      }

      // FLEET-MAP: liefert die öffentlichen IPv4-Adressen aller Flotten-Knoten.
      // Geschützt über den Studio-Token – die App (app-1) ruft das beim Start
      // auf und verdrahtet master-player/stem-ai damit zur Laufzeit.
      if (url.pathname === '/api/fleet-map') {
        const token = (request.headers.get('x-studio-token') ?? '').trim();
        if (!token || token !== env.STUDIO_ACCESS_TOKEN) {
          return json({ error: 'nicht autorisiert' }, 401);
        }
        const servers = await fleetServers(env);
        const fleet = {};
        for (const [name, s] of Object.entries(servers)) {
          fleet[name] = s.public_net?.ipv4?.ip ?? '';
        }
        return json({ fleet });
      }

      // FLEET-WIRING: Firewalls für master/ai auf die aktuelle app-1-IP
      // verdrahten (master-player 8000, stem-ai 8000).
      if (url.pathname === '/api/wire-fleet' && request.method === 'POST') {
        if (!(await checkSession(env, request))) return json({ error: 'nicht eingeloggt' }, 401);
        const servers = await fleetServers(env);
        const appIp = servers['audiomonastry-app-1']?.public_net?.ipv4?.ip ?? '';
        const appFirewall = await syncAppFirewall(env);
        const dns = appIp
          ? await syncOriginDns(env, appIp)
          : { ok: false, code: 'no-app-ip', message: 'app-1 hat noch keine IP.' };
        const ports = await openFleetPorts(env);
        const serviceDns = env.PORTAL_SERVICE_DNS === '1'
          ? await syncServiceDns(env, await fleetServers(env)) : { ok: true, disabled: true };
        // F6: RTC-Zustand mitmelden (SFU-Adresse + TURN). Der Report ist die
        // Betreiber-Sicht auf genau die Werte, die /api/webrtc-config ausliefert.
        const rtc = rtcEnvWiring(env);
        // F1: derselbe Klartextgrund wie im Wake-Ergebnis - ein fehlender oder
        // abgelaufener Cloudflare-Token darf hier nicht still bleiben.
        const summary = wiringSummary({ appFirewall, dns, ports });
        return json({ ...summary, ok: summary.ok && serviceDns.ok, appFirewall, dns, ports, rtc, serviceDns });
      }

      // OPS-Snapshot: erzeugt je laufendem Flotten-Server einen Snapshot
      // (POST /servers/{id}/actions/create_image) und löscht alte Snapshots
      // (Auto-Retention: letzte 2 je Rolle). Nur mit Session-Cookie.
      // Optionaler Body { commit, version } wird als Label am Snapshot
      // gespeichert – so kann ein Preflight prüfen, ob der Snapshot den
      // aktuellen Release-Stand enthält.
      if (url.pathname === '/api/refresh-snapshots' && request.method === 'POST') {
        if (!(await checkSession(env, request))) return json({ error: 'nicht eingeloggt' }, 401);
        const body = await request.json().catch(() => ({}));
        const meta = {
          commit: String(body?.commit ?? '').trim(),
          version: String(body?.version ?? '').trim(),
        };
        return json(await refreshSnapshots(env, meta));
      }

      // OPS-Snapshot: aktuelle Rollen-Snapshots auflisten (Session-Cookie).
      if (url.pathname === '/api/snapshots') {
        if (!(await checkSession(env, request))) return json({ error: 'nicht eingeloggt' }, 401);
        const images = await listSnapshots(env);
        return json({
          snapshots: images.map((img) => ({
            id: img.id,
            name: img.name ?? '',
            description: img.description ?? '',
            created: img.created ?? '',
            status: img.status ?? '',
            disk_size: img.disk_size ?? null,
            role: snapshotRoleOf(img),
            commit: img.labels?.commit ?? null,
            version: img.labels?.version ?? null,
          })),
        });
      }

      // Unbekannte /api/*-Routen NICHT blockieren – sie gehören der App
      // (z. B. /api/health, /api/ai/*, /api/metrics) und werden unten
      // durch den Proxy an den Origin weitergereicht.
    }

    // Portal-Seite immer unter /portal erreichbar
    if (url.pathname === '/portal' || url.pathname.startsWith('/portal/')) {
      return new Response(PAGE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    }

    // Hauptdomain: wenn Flotte bereit -> Proxy auf app-1, sonst Portal-Seite
    const servers = await fleetServers(env);
    const app = servers['audiomonastry-app-1'];
    if (app && app.status === 'running' && app.public_net?.ipv4?.ip) {
      // Proxy mit ORIGINAL-URL (Host + SNI = Domain, kein Host=IP → kein
      // Cloudflare-Fehler 1003). resolveOverride über den origin-Host
      // (DNS wird bei jedem Wake auf die aktuelle app-1-IP synchronisiert).
      const proxied = new Request(request.url, request);
      return fetch(proxied, { cf: { resolveOverride: ORIGIN_HOST } });
    }

    return new Response(PAGE_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  },

  async scheduled(event, env) {
    // P-3-Fix: ohne Konfiguration keine Server anfassen. Der GPU-Wächter läuft trotzdem.
    let servers = null;
    let note;
    try {
      const problems = portalConfigProblems(env);
      if (problems.length > 0) throw new Error(problems.join('; '));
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

    await stopFleet(env);
    console.log(`[portal] Flotte gelöscht (${existing.length} Server).`);
  },
};
