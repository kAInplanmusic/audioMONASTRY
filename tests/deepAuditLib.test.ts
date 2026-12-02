import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appendToTodo, dedupeFindings, findNextTodoId, TODO_AUDIT_MARKER } from '../scripts/deep-audit/report';
import type { AuditReport } from '../scripts/deep-audit/types';
import { parseAiFindings } from '../scripts/deep-audit/ai';
import { fingerprintFinding, globToRegExp, matchesAny } from '../scripts/deep-audit/pattern';
import { normalizeSeverity, SEVERITY_ORDER } from '../scripts/deep-audit/types';
import type { Finding } from '../scripts/deep-audit/types';

function sampleFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    file: 'src/a.ts',
    line: 1,
    severity: 'high',
    category: 'security',
    title: 'Test',
    message: 'Testbefund',
    source: 'deepseek-flash',
    fingerprint: 'fp',
    ...overrides,
  };
}

describe('deep-audit pattern', () => {
  it('matcht Glob-Muster mit **', () => {
    expect(matchesAny(['server/**'], 'server/index.ts')).toBe(true);
    expect(matchesAny(['server/**'], 'src/server/index.ts')).toBe(false);
    expect(matchesAny(['**/*.ts'], 'src/a.ts')).toBe(true);
    expect(globToRegExp('*.ts').test('a.ts')).toBe(true);
  });

  it('erzeugt stabile Fingerprints', () => {
    const a = fingerprintFinding({ file: 'a.ts', line: 3, category: 'bug', message: 'Fehler', source: 'x' });
    const b = fingerprintFinding({ file: 'a.ts', line: 3, category: 'bug', message: 'Fehler', source: 'y' });
    const c = fingerprintFinding({ file: 'a.ts', line: 4, category: 'bug', message: 'Fehler', source: 'y' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('deep-audit findings', () => {
  it('dedupliziert Findings nach Datei/Zeile/Kategorie/Meldung', () => {
    const merged = dedupeFindings([
      sampleFinding({ source: 'deepseek-flash' }),
      sampleFinding({ source: 'hf-qwen' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].source).toContain('deepseek-flash');
    expect(merged[0].source).toContain('hf-qwen');
  });

  it('behält schwereren Severity beim Dedupe', () => {
    const merged = dedupeFindings([
      sampleFinding({ severity: 'medium', source: 'eslint' }),
      sampleFinding({ severity: 'high', source: 'semgrep' }),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].severity).toBe('high');
  });

  it('parst AI-JSON-Findings mit Fallback-Datei', () => {
    const findings = parseAiFindings(
      [{ file: 'server.ts', line: 42, severity: 'high', category: 'security', title: 'X', message: 'Y' }],
      'hf-qwen',
      'default.ts',
      ['server.ts', 'src/a.ts'],
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].file).toBe('server.ts');
    expect(findings[0].source).toBe('hf-qwen');
  });

  it('normalisiert Severity-Werte', () => {
    expect(normalizeSeverity('KRITISCH')).toBe('critical');
    expect(normalizeSeverity('Hoch')).toBe('high');
    expect(normalizeSeverity('unbekannt')).toBe('medium');
  });
});

describe('deep-audit todo', () => {
  it('vergibt fortlaufende DA-IDs ohne Duplikate', () => {
    const todo = '- [ ] **DA-2026-09-04-001**\n';
    expect(findNextTodoId(todo, '2026-09-04')).toBe('DA-2026-09-04-002');
    expect(findNextTodoId('', '2026-09-04')).toBe('DA-2026-09-04-001');
  });
});

describe('deep-audit appendToTodo', () => {
  it('haengt neue Funde unter den Marker in TODO.md und dedupliziert', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'todo-'));
    try {
      writeFileSync(path.join(dir, 'TODO.md'), `# TODO\n\n## 13\n\n${TODO_AUDIT_MARKER}\n\n## Ende\n`, 'utf8');
      const report = { generatedAt: '2026-12-02T10:00:00.000Z' } as AuditReport;
      const findings = [sampleFinding({ severity: 'high' }), sampleFinding({ severity: 'low', line: 9 })];
      expect(appendToTodo(dir, report, findings)).toBe(path.join(dir, 'TODO.md'));
      const text = readFileSync(path.join(dir, 'TODO.md'), 'utf8');
      expect(text).toContain(`${TODO_AUDIT_MARKER}\n- [ ] **DA-2026-12-02-001 [P1] Test**`);
      expect(text.indexOf('DA-2026-12-02-001')).toBeLessThan(text.indexOf('## Ende'));
      expect(text).not.toContain(':9 (');
      expect(appendToTodo(dir, report, findings)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('schreibt nichts, wenn TODO.md oder der Marker fehlt', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'todo-'));
    try {
      const report = { generatedAt: '2026-12-02T10:00:00.000Z' } as AuditReport;
      expect(appendToTodo(dir, report, [sampleFinding()])).toBeNull();
      writeFileSync(path.join(dir, 'TODO.md'), '# TODO ohne Marker\n', 'utf8');
      expect(appendToTodo(dir, report, [sampleFinding()])).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('deep-audit severity', () => {
  it('ordnet Severity', () => {
    expect(SEVERITY_ORDER.critical).toBeGreaterThan(SEVERITY_ORDER.high);
    expect(SEVERITY_ORDER.high).toBeGreaterThan(SEVERITY_ORDER.medium);
    expect(SEVERITY_ORDER.low).toBeGreaterThan(SEVERITY_ORDER.info);
  });
});
