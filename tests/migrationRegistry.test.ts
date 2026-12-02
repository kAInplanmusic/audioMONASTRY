/**
 * Audit 2026-12-02: Migrations-Registry eindeutig.
 * Jede Datei in supabase/migrations/ registriert in ai_migrations genau ihren
 * Dateinamen (ohne .sql), idempotent. Vorher meldeten 7 Dateien fremde Nummern
 * aus dem historischen Satz database/, 009 kollidierte mit 003, 011/012 fehlten.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = path.resolve(process.cwd(), 'supabase/migrations');
const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
const versionsOf = (sql: string) =>
  [...sql.matchAll(/insert into public\.ai_migrations \(version, description\)\s*values\s*\(\s*'([^']+)'/gi)].map((m) => m[1]);

describe('ai_migrations-Registry', () => {
  it('jede Datei registriert genau ihren eigenen Dateinamen', () => {
    for (const file of files) {
      const sql = readFileSync(path.join(dir, file), 'utf8');
      const stem = file.replace(/\.sql$/, '');
      expect(sql, file).toContain(`('${stem}'`);
      expect(sql, file).toMatch(/on conflict \(version\) do nothing/);
    }
  });

  it('ausser 017 (Abgleich) registriert jede Datei nur sich selbst - keine Kollision', () => {
    for (const file of files.filter((f) => !f.startsWith('017_'))) {
      const sql = readFileSync(path.join(dir, file), 'utf8');
      expect(versionsOf(sql), file).toEqual([file.replace(/\.sql$/, '')]);
    }
  });

  it('017 ordnet alle alten Zahlen-Eintraege einer Datei zu, die es gibt', () => {
    const sql = readFileSync(path.join(dir, '017_ai_migrations_registry.sql'), 'utf8');
    const mapped = [...sql.matchAll(/\('(\d{3})', '([^']+)'\)/g)].map((m) => m[2]);
    expect(mapped.length).toBe(11);
    for (const stem of mapped) expect(files).toContain(`${stem}.sql`);
  });
});
