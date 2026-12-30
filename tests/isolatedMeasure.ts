import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * Rechenzeit in einem eigenen Node-Prozess mit gebündeltem Code messen, wie im ausgelieferten Worklet:
 * Der Testlauf ersetzt sonst jeden Zugriff auf Importe durch einen Umweg, und die Abdeckungsmessung
 * (`test:coverage`) zählt jeden Zweig mit – beides gibt es im Browser nicht und verdoppelt die Zeit.
 * `code` (TypeScript, Importe relativ zu `tests/`) gibt sein Ergebnis mit `report(wert)` zurück.
 */
export async function measureIsolated<T>(code: string): Promise<T> {
  const out = await build({
    stdin: { contents: `const report = (v: unknown) => process.stdout.write(JSON.stringify(v));\n${code}`, loader: 'ts', resolveDir: fileURLToPath(new URL('.', import.meta.url)) },
    bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'error',
  });
  const dir = mkdtempSync(join(tmpdir(), 'measure-'));
  try {
    const file = join(dir, 'measure.mjs');
    writeFileSync(file, out.outputFiles[0].contents);
    const env = { ...process.env };
    delete env.NODE_V8_COVERAGE;
    delete env.NODE_OPTIONS;
    return JSON.parse(execFileSync(process.execPath, [file], { env, encoding: 'utf8', timeout: 60_000 })) as T;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
