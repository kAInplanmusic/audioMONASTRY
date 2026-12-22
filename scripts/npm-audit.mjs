#!/usr/bin/env node
/**
 * audioMONASTRY · Sicherheits-Audit der Abhaengigkeiten
 * =====================================================================
 * WARUM EIGENES SKRIPT STATT `npm audit` (messbarer Gate-Defekt, 2026-09-19):
 *
 *   $ npm audit
 *   npm notice This endpoint is being retired. Use the bulk advisory endpoint instead.
 *   npm error audit endpoint returned an error
 *   npm error 400 Bad Request - POST https://registry.npmjs.org/-/npm/v1/security/audits/quick
 *
 * npm 10.x (node 22.23.2) postet weiter an den abgekuendigten `quick`-Endpunkt und
 * bekommt 400 - damit schlaegt `npm run security` (und damit `npm run verify`)
 * DAUERHAFT fuer jeden fehl, unabhaengig vom Code. Gemessen am 2026-09-19:
 *   bulk  (/-/npm/v1/security/advisories/bulk)  -> HTTP 503 (Dienst gestoert)
 *   full  (/-/npm/v1/security/audits)           -> HTTP 200 (liefert Advisories)
 *
 * Dieses Skript fragt deshalb selbst ab - den vom Registry-Betreiber empfohlenen
 * **bulk**-Endpunkt UND den **full**-Endpunkt, und wertet die Vereinigung (und SAGT,
 * wer geantwortet hat). Sind beide nicht erreichbar, endet das Gate mit Fehler: eine
 * ungepruefte Abhaengigkeitsliste darf nicht als "gruen" durchgehen.
 *
 * Schwellwert: Advisories ab `high` lassen das Gate fehlschlagen (critical ebenso).
 * moderate/niedrig werden gemeldet, aber nicht gewertet.
 *
 * Aufruf: node scripts/npm-audit.mjs
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BULK_URL = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk';
const FULL_URL = 'https://registry.npmjs.org/-/npm/v1/security/audits';
const FAIL_SEVERITIES = new Set(['high', 'critical']);

/**
 * Abhaengigkeiten aus package-lock.json (v2/v3) als {name: [versionen]}.
 * ALLE installierten Versionen: dasselbe Paket liegt oft mehrfach im Baum, und
 * gerade die verschachtelte alte Version ist die verwundbare. Der bulk-Endpunkt
 * verlangt ausserdem Listen; mit einem String antwortet er HTTP 400 (2026-12-22).
 */
export function dependenciesFromLock(lockText) {
  const lock = JSON.parse(lockText);
  const packages = lock.packages ?? {};
  const deps = new Map();
  for (const [path, meta] of Object.entries(packages)) {
    if (!path.includes('node_modules/')) continue; // Root-Paket ueberspringen
    const name = meta?.name ?? packageNameFromPath(path); // `name` steht nur bei npm-Aliassen
    const version = meta?.version;
    if (!version) continue;
    const versions = deps.get(name) ?? [];
    if (!versions.includes(version)) versions.push(version);
    deps.set(name, versions);
  }
  return Object.fromEntries(deps);
}

/** Paketname aus einem Lock-Pfad ("node_modules/a/node_modules/@s/b" -> "@s/b"). */
export function packageNameFromPath(path) {
  const idx = path.lastIndexOf('node_modules/');
  return idx === -1 ? '' : path.slice(idx + 'node_modules/'.length);
}

const postJson = async (url, body) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'npm-command': 'audit' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = null;
  }
  return { status: res.status, data };
};

const toFinding = (adv, module) => ({
  module: String(module ?? ''),
  severity: String(adv.severity ?? 'unknown'),
  title: String(adv.title ?? ''),
  vulnerable: String(adv.vulnerable_versions ?? ''),
  url: adv.url ?? '',
});

/** full-Endpunkt: kennt je Paket nur eine Version, deshalb ein Durchgang je Versionsebene. */
async function queryFull(deps) {
  const rounds = Math.max(1, ...Object.values(deps).map((versions) => versions.length));
  const findings = [];
  for (let i = 0; i < rounds; i += 1) {
    const layer = Object.entries(deps).filter(([, versions]) => versions[i]).map(([name, versions]) => [name, versions[i]]);
    const res = await postJson(FULL_URL, {
      name: 'audiomonastry',
      version: '1.0.0',
      requires: Object.fromEntries(layer),
      dependencies: Object.fromEntries(
        layer.map(([name, version]) => [name, { version, integrity: '', requires: {}, dependencies: {} }]),
      ),
    }).catch((e) => ({ status: 0, data: null, error: e.message }));
    if (res.status !== 200 || !res.data?.advisories) return { ok: false, status: res.status, findings: [] };
    findings.push(...Object.values(res.data.advisories).map((adv) => toFinding(adv, adv.module_name)));
  }
  return { ok: true, status: 200, findings };
}

async function queryBulk(deps) {
  const res = await postJson(BULK_URL, deps).catch((e) => ({ status: 0, data: null, error: e.message }));
  if (res.status !== 200 || !res.data || res.data.error) return { ok: false, status: res.status, findings: [] };
  return {
    ok: true,
    status: 200,
    findings: Object.entries(res.data).flatMap(([name, list]) => (list ?? []).map((adv) => toFinding(adv, name))),
  };
}

/**
 * Fragt BEIDE Endpunkte ab und vereinigt die Befunde: antwortet einer leer oder
 * gar nicht, verdeckt er nicht mehr, was der andere meldet. `source` ist nur
 * `null`, wenn keiner geantwortet hat.
 */
export async function collectAdvisories(deps) {
  const [bulk, full] = await Promise.all([queryBulk(deps), queryFull(deps)]);
  if (!bulk.ok && !full.ok) {
    return { source: null, findings: [], error: `bulk HTTP ${bulk.status ?? '?'}, full HTTP ${full.status ?? '?'}` };
  }
  const unique = new Map();
  for (const f of [...bulk.findings, ...full.findings]) {
    const key = `${f.module}|${f.url || f.title}`;
    if (!unique.has(key)) unique.set(key, f);
  }
  return {
    source: [bulk.ok && 'bulk', full.ok && 'full'].filter(Boolean).join('+'),
    findings: [...unique.values()],
    bulkStatus: bulk.status,
    fullStatus: full.status,
  };
}

const main = async () => {
  const lockPath = join(ROOT, 'package-lock.json');
  const deps = dependenciesFromLock(readFileSync(lockPath, 'utf8'));
  const count = Object.keys(deps).length;
  const result = await collectAdvisories(deps);

  if (!result.source) {
    console.error(`❌ Sicherheits-Audit nicht moeglich: ${result.error}`);
    console.error('   (${count} Abhaengigkeiten NICHT geprueft — das Gate darf nicht gruen sein.)'.replace('${count}', String(count)));
    process.exit(3);
  }

  const bySeverity = {};
  for (const f of result.findings) bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  const blocking = result.findings.filter((f) => FAIL_SEVERITIES.has(f.severity));

  console.log(`Sicherheits-Audit (${result.source}-Endpunkt): ${count} Abhaengigkeiten geprueft.`);
  console.log(`  Befunde: ${result.findings.length} ${JSON.stringify(bySeverity)}`);
  for (const [name, code] of [['bulk', result.bulkStatus], ['full', result.fullStatus]]) {
    if (code !== 200) console.log(`  Hinweis: der ${name}-Endpunkt antwortete HTTP ${code} - nur der andere wurde gewertet.`);
  }

  if (blocking.length > 0) {
    console.error(`\n❌ ${blocking.length} Befund(e) ab Schweregrad high:`);
    for (const f of blocking.slice(0, 25)) {
      console.error(`   ${f.severity.toUpperCase()}  ${f.module}  (${f.vulnerable})  ${f.title.slice(0, 70)}`);
    }
    process.exit(1);
  }

  if (result.findings.length > 0) {
    console.log('   Keine Befunde ab high - moderate/niedrig sind gemeldet, aber nicht blockierend.');
  }
  console.log('✅ Keine blockierenden Sicherheitsbefunde.');
};

if (process.argv[1] && process.argv[1].endsWith('npm-audit.mjs')) {
  main().catch((e) => {
    console.error(`❌ Sicherheits-Audit abgebrochen: ${e.message}`);
    process.exit(3);
  });
}
