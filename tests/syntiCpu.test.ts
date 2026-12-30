// @vitest-environment node
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

/**
 * Rechenzeit des Schicht-Synths je 128er-Block bei 48 kHz (Budget 2,67 ms).
 * Gemessen wird der Median: er zeigt die Rechenlast, nicht die Störungen anderer
 * Prozesse auf dem Prüfrechner. Gerechnet wird mit gebündeltem Code in einem eigenen
 * Node-Prozess, wie im ausgelieferten Worklet: Der Testlauf ersetzt sonst jeden Zugriff
 * auf Importe durch einen Umweg, und die Abdeckungsmessung (`test:coverage`) zählt jeden
 * Zweig mit – beides gibt es im Browser nicht und verdoppelt die gemessene Zeit.
 */
const MEASURE = `
import { performance } from 'node:perf_hooks';
import { BLOCK, SR, bankWith } from './syntiHelpers';
const budget = (BLOCK / SR) * 1000;
const measure = (patch: Record<string, unknown>, notes: number) => {
  const bank = bankWith(patch);
  for (let i = 0; i < notes; i++) bank.handle({ kind: 'note', on: true, note: 48 + i * 3, velocity: 0.8 });
  for (let i = 0; i < 400; i++) bank.render(BLOCK);
  const times: number[] = [];
  for (let i = 0; i < 1500; i++) { const t = performance.now(); bank.render(BLOCK); times.push(performance.now() - t); }
  times.sort((a, b) => a - b);
  return { voices: bank.voiceCount, median: times[750] / budget, p99: times[1485] / budget };
};
const osc = { aS: 1, unison: 7, detune: 0.4, filter: 2, cutoff: 2000, envAmt: 0.3 };
const fx = { drive: 0.3, chorus: 0.4, delay: 0.3, reverb: 0.4, routes: [{ source: 1, target: 1, depth: 0.3 }, { source: 2, target: 2, depth: 0.3 }] };
const full = measure({ ...fx, layers: [{ ...osc }, { ...osc, source: 'wave', wave: 1 }, { source: 'fm', fm: 3, filter: 2 }, { source: 'grain', gDensity: 40, aS: 1, filter: 2 }] }, 8);
const typical = measure({ ...fx, layers: [{ ...osc, unison: 3 }, { source: 'wave', aS: 1 }] }, 8);
process.stdout.write(JSON.stringify({ full, typical }));
`;
interface Measured { voices: number; median: number; p99: number }

describe('syntisamplerMONK: Rechenzeit', () => {
  it('8 Stimmen mit 4 vollen Schichten bleiben unter der Hälfte des Budgets', async () => {
    const out = await build({
      stdin: { contents: MEASURE, loader: 'ts', resolveDir: fileURLToPath(new URL('.', import.meta.url)) },
      bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'error',
    });
    const dir = mkdtempSync(join(tmpdir(), 'synti-cpu-'));
    let result: { full: Measured; typical: Measured };
    try {
      const file = join(dir, 'measure.mjs');
      writeFileSync(file, out.outputFiles[0].contents);
      const env = { ...process.env };
      delete env.NODE_V8_COVERAGE;
      delete env.NODE_OPTIONS;
      result = JSON.parse(execFileSync(process.execPath, [file], { env, encoding: 'utf8', timeout: 60_000 })) as typeof result;
    } finally { rmSync(dir, { recursive: true, force: true }); }
    const { full, typical } = result;
    const pct = (x: number) => `${(x * 100).toFixed(1)} %`;
    console.info(`[synti] 8 Stimmen × 4 volle Schichten: Median ${pct(full.median)}, p99 ${pct(full.p99)} · 8 Stimmen × 2 Schichten: ${pct(typical.median)}, p99 ${pct(typical.p99)}`);
    expect(full.voices).toBe(8);
    expect(full.median).toBeLessThan(0.5);
    expect(typical.median).toBeLessThan(0.25);
  }, 90_000);
});
