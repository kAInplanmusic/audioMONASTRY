import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const envExample = readFileSync(resolve(process.cwd(), '.env.example'), 'utf8');
const sensitiveKeys = [
  'STUDIO_ACCESS_TOKEN', 'SESSION_SECRET', 'SCRAPE_TOKEN', 'CFS3_ACCESS_KEY', 'CFS3_SECRET_KEY',
  'SUPABASE_SERVICE_ROLE_KEY', 'CLOUDFLARE_API_TOKEN', 'TURN_STATIC_AUTH_SECRET', 'GHCR_PASSWORD', 'GHCR_TOKEN',
];

describe('.env.example secret hygiene', () => {
  it('contains only empty values or explicit placeholders for secret-bearing variables', () => {
    for (const key of sensitiveKeys) {
      const assignments = envExample.split(/\r?\n/)
        .map(line => line.match(new RegExp(`^\\s*#?\\s*${key}=(.*)$`)))
        .filter((match): match is RegExpMatchArray => match !== null);
      expect(assignments.length, `${key} should be documented in the template`).toBeGreaterThan(0);
      for (const [, rawValue] of assignments) {
        const value = rawValue.trim().replace(/^['"]|['"]$/g, '');
        expect(value === '' || value.startsWith('<') || value.startsWith('REPLACE_ME'), `${key} must not contain a credential`).toBe(true);
      }
    }
  });

  it('does not embed recognizable provider tokens or signed JWT credentials', () => {
    expect(envExample).not.toMatch(/cfat_[A-Za-z0-9_-]{20,}/);
    expect(envExample).not.toMatch(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
    expect(envExample).not.toMatch(/^[#\s]*CFS3_SECRET_KEY=[a-f0-9]{32,}/m);
  });
});
