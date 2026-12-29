import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * Build-Args des Browser-Bundles. `.env*` liegt nicht im Docker-Kontext, deshalb muss jeder
 * Frontend-Schalter als `--build-arg` ankommen (Launch-Fehler 2026-11-06). Seit 2026-12-29 (Betreiber)
 * gehoeren Supabase-Werte nicht mehr dazu: der Browser fragt nur den eigenen Server.
 */
const ROOT = join(__dirname, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
const SUPABASE_VITE = /VITE_(SB|SUPABASE)_/;

describe('Deploy: VITE-Build-Args', () => {
  const dockerignore = read('.dockerignore');

  it('beide Dockerfiles und compose reichen die Frontend-Schalter durch', () => {
    for (const name of ['Dockerfile', 'Dockerfile.hetzner']) {
      for (const v of ['VITE_V2_AUDIO_MODE', 'VITE_SOCKET_IO_SIGNALING_URL']) {
        expect(read(name), `${name} braucht ARG ${v}`).toMatch(new RegExp(`^ARG ${v}=`, 'm'));
      }
    }
    expect(read('docker-compose.hetzner.yml')).toMatch(/VITE_V2_AUDIO_MODE:/);
    expect(read('deploy.sh')).toMatch(/--build-arg "\$\{vite_key\}=\$\{vite_val\}"/);
  });

  it('kein Build-Weg reicht Supabase-Werte an den Browser weiter', () => {
    for (const p of ['Dockerfile', 'Dockerfile.hetzner', 'docker-compose.hetzner.yml', 'deploy.sh', '.env.example', '.env.hetzner.example',
      '.github/workflows/production-deploy.yml', 'src/lib/supabaseClient.ts', 'src/vite-env.d.ts']) {
      expect(read(p), p).not.toMatch(SUPABASE_VITE);
    }
    // Alte Knoten-.env duerfen gelesen, aber nicht mehr geschrieben werden.
    expect(read('scripts/production/bootstrap.py')).not.toMatch(/VITE_(SB|SUPABASE)_\w+=/);
  });

  it('Vite laesst nur gelistete Praefixe ins Bundle, auch wenn Cloud-Werte gesetzt sind', async () => {
    const { loadEnv } = await import('vite');
    const list = /CLIENT_ENV_PREFIXES = \[([^\]]+)\]/.exec(read('vite.config.ts'))![1];
    const prefixes = [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(read('vite.config.ts')).toMatch(/envPrefix: CLIENT_ENV_PREFIXES/);
    vi.stubEnv('VITE_SB_URL', 'https://x.supabase.co');
    vi.stubEnv('VITE_SUPABASE_ANON_PUB', 'sb_publishable_x');
    vi.stubEnv('VITE_CFR2_ACCOUNT_ID', 'konto');
    vi.stubEnv('VITE_V2_AUDIO_MODE', 'v2');
    const env = loadEnv('production', join(ROOT, 'tests'), prefixes);
    vi.unstubAllEnvs();
    expect(env.VITE_V2_AUDIO_MODE).toBe('v2');
    expect(Object.keys(env).filter((k) => /SB_|SUPABASE|CFR2|CFS3/.test(k))).toEqual([]);
  });

  it('.dockerignore haelt .env draussen und die Beispiele drin', () => {
    expect(dockerignore).toMatch(/^\.env$/m);
    expect(dockerignore).toMatch(/^\.env\.\*$/m);
    expect(dockerignore).toMatch(/^!\.env\.example$/m);
    expect(dockerignore).toMatch(/^!\.env\.hetzner\.example$/m);
    expect(dockerignore).toMatch(/^!\.env\.deploy\.example$/m);
  });
});
