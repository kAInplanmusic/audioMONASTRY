// @vitest-environment node
/** Arbeitsstand sichern und zuruecksichern - mit echtem Redis, Attrappen nur fuer Docker und den Speicher. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PORT = '6391';
let root = '', server: ChildProcess | undefined;
const cli = (...args: string[]) => spawnSync('redis-cli', ['-p', PORT, '--raw', ...args], { encoding: 'utf8' }).stdout?.trimEnd();
const run = (...args: string[]) => spawnSync('bash', [join(root, 'app/scripts/hetzner/state-backup.sh'), ...args], {
  encoding: 'utf8', env: { PATH: `${root}/bin:${process.env.PATH}`, ROOT: root, ...extra },
});
let extra: Record<string, string> = {};

describe('state-backup.sh', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'state-'));
    for (const dir of ['bin', 'app/scripts/hetzner', 'uploads', 'r2']) mkdirSync(join(root, dir), { recursive: true });
    cpSync(resolve('scripts/hetzner/state-backup.sh'), join(root, 'app/scripts/hetzner/state-backup.sh'));
    writeFileSync(join(root, 'app/scripts/r2-backup-run.sh'), `set -e
case "$1" in
  upload) mkdir -p "$ROOT/r2/$(dirname "$3")"; cp "$2" "$ROOT/r2/$3" ;;
  restore) cp "$ROOT/r2/$2" "$3" ;;
  list) cd "$ROOT/r2"; echo "S3-BACKUP: x"; find "$2" -type f 2>/dev/null | sed 's/$/  5 bytes  2026/' ;;
esac
`);
    writeFileSync(join(root, 'bin/docker'), `#!/bin/bash
case "$1" in
  exec) shift 4; exec redis-cli -p ${PORT} "$@" ;;
  stop|start) echo "$1" >> "$ROOT/docker.log" ;;
  cp) if [ "$2" = - ]; then tar -xf - -C "$ROOT/uploads" --no-same-owner; else cp -r "$ROOT/uploads/." "$3"; fi ;;
esac
`);
    chmodSync(join(root, 'bin/docker'), 0o755);
    server = spawn('redis-server', ['--port', PORT, '--save', '', '--dir', root], { stdio: 'ignore' });
    server.on('error', () => undefined);
    for (let i = 0; i < 50 && cli('ping') !== 'PONG'; i++) await new Promise((r) => setTimeout(r, 50));
    if (cli('ping') !== 'PONG') throw new Error('redis-server/redis-cli fehlt (apt-get install redis-server)');
  });
  afterAll(() => { server?.kill(); rmSync(root, { recursive: true, force: true }); });

  it('stellt Session und Uploads bitgenau wieder her, Locks nicht', () => {
    const state = JSON.stringify({ name: 'Mönch\n"Set" 🎧', gain: -6 });
    expect(run('restore').stdout).toContain('keine Sicherung vorhanden');
    cli('set', 'audiomonastry:session-state', state);
    cli('set', 'audiomonastry:plugin-lock:eq', 'alt', 'EX', '500');
    writeFileSync(join(root, 'uploads/kick 1.wav'), Buffer.from([0, 255, 10, 13]));
    const saved = run('save');
    expect(saved.stderr).toBe('');
    expect(saved.stdout).toContain('1 Session-Eintraege, 1 Uploads');

    cli('flushall');
    rmSync(join(root, 'uploads/kick 1.wav'));
    expect(run('restore').stdout).toContain('eingespielt');
    expect(cli('get', 'audiomonastry:session-state')).toBe(state);
    expect(cli('exists', 'audiomonastry:plugin-lock:eq')).toBe('0');
    expect(readFileSync(join(root, 'uploads/kick 1.wav'))).toEqual(Buffer.from([0, 255, 10, 13]));
    expect(readFileSync(join(root, 'docker.log'), 'utf8')).toBe('stop\nstart\n');
  });

  it('neuer Server: seine eigene leere Erstsicherung verdraengt den alten Stand nicht', () => {
    const dir = join(root, 'r2/backups/state');
    const real = 'state_20260101T000000Z.tar.gz'; // fester Name: zwei Sicherungen in derselben Sekunde hiessen gleich
    renameSync(join(dir, readdirSync(dir)[0]), join(dir, real));
    const state = cli('get', 'audiomonastry:session-state');
    cli('flushall');
    cli('set', 'audiomonastry:session-state', 'leer');
    expect(run('save').status).toBe(0);
    const own = readdirSync(dir).filter((f) => f !== real)[0];
    cpSync(join(dir, own), join(dir, 'state_20990101T000100Z.tar.gz'));
    rmSync(join(dir, own));
    try {
      extra = { STATE_BEFORE: '20990101T000000Z' };
      expect(run('restore').stdout).toContain(real);
      expect(cli('get', 'audiomonastry:session-state')).toBe(state);
      extra = { STATE_BEFORE: '20000101T000000Z' };
      expect(run('restore').stdout).toContain('keine Sicherung vorhanden');
      extra = { STATE_BEFORE: '' };
      expect(run('restore').stdout).toContain('state_20990101T000100Z');
      expect(run('restore', `backups/state/${real}`).stdout).toContain(real);
    } finally { extra = {}; }
  });

  it('meldet einen Fehler, wenn der Speicher nicht annimmt', () => {
    writeFileSync(join(root, 'app/scripts/r2-backup-run.sh'), 'echo "HTTP 401" >&2; exit 1\n');
    const before = readdirSync(join(root, 'r2/backups/state')).length;
    expect(run('save').status).not.toBe(0);
    expect(readdirSync(join(root, 'r2/backups/state'))).toHaveLength(before);
    expect(existsSync(join(root, 'uploads/kick 1.wav'))).toBe(true);
  });
});
