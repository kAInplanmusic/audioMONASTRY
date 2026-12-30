// @vitest-environment node
/**
 * Verkabelung App -> Pods über echtes HTTPS auf 127.0.0.1: startet die acht Ersatz-Pods, schickt je Modell einen
 * Auftrag durch den echten VastProvider und wertet das Protokoll der Pods aus. Die Einzeltests (podRouting,
 * podRoutingIndependence) prüfen die Zuordnung, dieser Test, dass der Auftrag beim richtigen Pod ankommt.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const ROOT = path.resolve(__dirname, '..');
const dir = mkdtempSync(path.join(tmpdir(), 'fake-fleet-'));
const file = (name: string) => path.join(dir, name);
const rows = (name: string) => readFileSync(file(name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

const isFree = (port: number) => new Promise<boolean>((resolve) => {
  const server = createServer().once('error', () => resolve(false));
  server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
});

/** Acht freie Ports am Stück (unterhalb der Ports, die das System selbst vergibt). */
async function freeBasePort(): Promise<number> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const base = 20_000 + Math.floor(Math.random() * 10_000);
    if ((await Promise.all(Array.from({ length: 8 }, (_, i) => isFree(base + i)))).every(Boolean)) return base;
  }
  throw new Error('keine acht freien Ports am Stück');
}

beforeAll(async () => {
  // Nur PATH/HOME: weder echte Anbieter-Schlüssel noch eine lokale KI-Einstellung dürfen mitwirken.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, BASE_PORT: String(await freeBasePort()),
    // Zufällige Schlüssel beginnen in 1 von 64 Fällen mit „-“; damit müssen die Pods ebenfalls starten.
    AI_POD_TOKEN: `-${'t'.repeat(47)}` } as unknown as NodeJS.ProcessEnv;
  // `bash -c`: die Pods laufen im Hintergrund weiter und dürfen die Ausgabe des Startskripts nicht offen halten.
  await run('bash', ['-c', 'bash scripts/sim/run_fake_fleet.sh "$0" >/dev/null 2>&1', dir], { cwd: ROOT, env });
  const fleet = Object.fromEntries(readFileSync(file('sim-runtime.env'), 'utf8').split('\n').filter(Boolean)
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  await run(process.execPath, ['--import', 'tsx', 'scripts/sim/app-call-check.ts', file('app-calls.jsonl')], {
    cwd: ROOT, env: { ...env, ...fleet, AI_MODE: 'on-with-visuals', VAST_POLL_INITIAL_MS: '50' },
  });
}, 90_000);

afterAll(() => {
  for (const pid of readFileSync(file('pids'), 'utf8').split('\n').filter(Boolean)) {
    try { process.kill(Number(pid)); } catch { /* schon beendet */ }
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('Verkabelung gegen die Ersatz-Flotte', () => {
  it('jedes Modell aus MODEL_POD wird angesprochen, keines landet auf dem falschen Pod', async () => {
    const { stdout } = await run('python3', ['scripts/sim/evaluate_wiring.py', file('requests.jsonl'), '--app-calls', file('app-calls.jsonl'), '--expect-models', 'all'], { cwd: ROOT })
      .catch((error: { stdout: string }) => error);
    expect(JSON.parse(stdout)).toMatchObject({ passed: true, misrouted: 0, unknownModels: 0, expectedButNotHit: [], appCallsFailed: 0 });
  });

  it('LEGO läuft auf voice, Stem-Trennung auf studio, Gesang auf music', () => {
    const roles = (match: (row: Record<string, unknown>) => boolean) => [...new Set(rows('requests.jsonl').filter(match).map((row) => row.role))];
    expect(roles((row) => row.model === 'acestep-v15-xl-base')).toEqual(['voice']);
    expect(roles((row) => row.task === 'stem.separate')).toEqual(['studio']);
    expect(roles((row) => row.task === 'sing')).toEqual(['music']);
  });
});
