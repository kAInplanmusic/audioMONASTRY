// Off-Site-Backup auf Knoten ohne Node: scripts/r2-backup-run.sh faellt auf
// das App-Image per Docker zurueck. Geprueft mit Attrappen fuer node/docker.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('scripts/r2-backup-run.sh');
const dirs: string[] = [];

function fakeBin(opts: { nodeOk: boolean; dockerImage: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'r2run-'));
  dirs.push(dir);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const log = join(dir, 'docker.log');
  writeFileSync(join(bin, 'node'), `#!/bin/sh\n${opts.nodeOk ? 'echo "host-node $*"; exit 0' : 'exit 1'}\n`);
  writeFileSync(join(bin, 'docker'), `#!/bin/sh
if [ "$1" = image ]; then ${opts.dockerImage ? 'exit 0' : 'exit 1'}; fi
for a in "$@"; do printf '%s\\n' "$a"; done > "${log}"
`);
  chmodSync(join(bin, 'node'), 0o755);
  chmodSync(join(bin, 'docker'), 0o755);
  return { dir, bin, log };
}

function run(bin: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
  });
}

afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('scripts/r2-backup-run.sh', () => {
  it('nutzt Host-node, wenn @aws-sdk/client-s3 aufloesbar ist', () => {
    const { bin } = fakeBin({ nodeOk: true, dockerImage: true });
    expect(run(bin, ['--check']).stdout.trim()).toBe('host-node');
    expect(run(bin, ['list', 'db/']).stdout).toContain('host-node scripts/r2-backup.mjs list db/');
  });

  it('faellt ohne Node auf das App-Image zurueck und reicht nur Backup-Variablennamen durch', () => {
    const { dir, bin, log } = fakeBin({ nodeOk: false, dockerImage: true });
    expect(run(bin, ['--check']).stdout.trim()).toBe('docker:audiomonastry:hetzner');
    const file = join(dir, 'b.tar.gz');
    writeFileSync(file, 'x');
    const res = run(bin, ['upload', file, 'backups/b.tar.gz'], {
      HOS_S3_SECRET_KEY: 'geheim-wert', OTHER_SECRET: 'nein',
    });
    expect(res.status).toBe(0);
    const args = readFileSync(log, 'utf8').trimEnd().split('\n');
    expect(args).toContain('HOS_S3_SECRET_KEY');
    expect(args.join(' ')).not.toContain('geheim-wert');
    expect(args).not.toContain('OTHER_SECRET');
    expect(args).toContain(`${dir}:${dir}:ro`);
    expect(args.slice(-6)).toEqual(['audiomonastry:hetzner', 'node', 'scripts/r2-backup.mjs', 'upload', file, 'backups/b.tar.gz']);
  });

  it('meldet klar, wenn weder Node noch Image vorhanden sind', () => {
    const { bin } = fakeBin({ nodeOk: false, dockerImage: false });
    const res = run(bin, ['list']);
    expect(res.status).toBe(127);
    expect(res.stderr).toContain('weder node');
  });

  it('ist syntaktisch gueltig', () => {
    expect(() => execFileSync('bash', ['-n', SCRIPT])).not.toThrow();
  });
});
