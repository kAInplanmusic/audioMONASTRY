#!/usr/bin/env node
/**
 * Flaky-Test-Detektor
 * ====================
 * Führt die Tests mehrfach aus und identifiziert Tests, die manchmal
 * bestehen und manchmal fehlschlagen.
 * 
 * Usage: node scripts/detect-flaky-tests.mjs [--runs=10] [--pattern=tests/**/*.test.ts]
 */

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const runs = Number(args.find(a => a.startsWith('--runs='))?.split('=')[1] ?? 10);
const pattern = args.find(a => a.startsWith('--pattern='))?.split('=')[1] ?? 'tests/**/*.test.ts';

interface TestResult {
  name: string;
  passed: boolean;
  duration: number;
}

interface FlakyTest {
  name: string;
  passes: number;
  failures: number;
  total: number;
  flakeRate: number;
}

async function runTests(runNumber: number): Promise<TestResult[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn('npx', ['vitest', 'run', '--reporter=json', pattern], {
      cwd: resolve(process.cwd()),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    proc.stdout.on('data', (data) => { stdout += data.toString(); });
    proc.stderr.on('data', (data) => { /* ignore */ });

    proc.on('close', (code) => {
      try {
        const report = JSON.parse(stdout);
        const results: TestResult[] = [];
        for (const suite of report.testResults) {
          for (const test of suite.assertionResults) {
            results.push({
              name: `${suite.name} > ${test.fullName}`,
              passed: test.status === 'passed',
              duration: test.duration,
            });
          }
        }
        resolve(results);
      } catch (e) {
        reject(new Error(`Run ${runNumber}: Failed to parse output: ${e}`));
      }
    });
  });
}

async function main() {
  console.log(`[flaky-detector] Starte ${runs} Testläufe für Pattern: ${pattern}`);
  console.log('[flaky-detector] Dies kann einige Minuten dauern...\n');

  const allResults = new Map<string, TestResult[]>();

  for (let i = 1; i <= runs; i++) {
    console.log(`[flaky-detector] Lauf ${i}/${runs}...`);
    try {
      const results = await runTests(i);
      for (const r of results) {
        if (!allResults.has(r.name)) allResults.set(r.name, []);
        allResults.get(r.name)!.push(r);
      }
      console.log(`  ${results.filter(r => r.passed).length}/${results.length} Tests bestanden`);
    } catch (e) {
      console.error(`[flaky-detector] Lauf ${i} fehlgeschlagen:`, e);
    }
  }

  // Flaky-Tests identifizieren
  const flaky: FlakyTest[] = [];
  for (const [name, results] of allResults) {
    if (results.length < 2) continue; // nur Tests, die mehrmals liefen
    const passes = results.filter(r => r.passed).length;
    const failures = results.filter(r => !r.passed).length;
    if (passes > 0 && failures > 0) {
      flaky.push({
        name,
        passes,
        failures,
        total: results.length,
        flakeRate: failures / results.length,
      });
    }
  }

  // Ausgabe
  console.log('\n=== Flaky-Test-Report ===');
  if (flaky.length === 0) {
    console.log('Keine flaky Tests gefunden! 🎉');
  } else {
    flaky.sort((a, b) => b.flakeRate - a.flakeRate);
    for (const f of flaky) {
      console.log(`${f.name}`);
      console.log(`  Passes: ${f.passes}/${f.total}, Failures: ${f.failures}/${f.total}, Flake-Rate: ${(f.flakeRate * 100).toFixed(1)}%`);
    }
    console.log(`\nGesamt: ${flaky.length} flaky Tests gefunden.`);
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('[flaky-detector] Fatal:', e);
  process.exit(1);
});