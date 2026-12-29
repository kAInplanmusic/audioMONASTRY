// @vitest-environment node
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Rechenzeit des Schicht-Synths je 128er-Block bei 48 kHz (Budget 2,67 ms).
 * Gemessen wird der Median: er zeigt die Rechenlast, nicht die Störungen anderer
 * Prozesse auf dem Prüfrechner. Gerechnet wird mit gebündeltem Code wie im
 * ausgelieferten Worklet: Der Testlauf ersetzt sonst jeden Zugriff auf Importe
 * durch einen Umweg, der im Browser nicht existiert und die Zeit fast verdoppelt.
 */
describe('syntisamplerMONK: Rechenzeit', () => {
  let BLOCK: number, SR: number, budget: number;
  let bankWith: typeof import('./syntiHelpers').bankWith;
  beforeAll(async () => {
    const out = await build({ entryPoints: [fileURLToPath(new URL('./syntiHelpers.ts', import.meta.url))], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'error' });
    ({ BLOCK, SR, bankWith } = await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(out.outputFiles[0].contents).toString('base64')}`) as typeof import('./syntiHelpers'));
    budget = (BLOCK / SR) * 1000;
  });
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

  it('8 Stimmen mit 4 vollen Schichten bleiben unter der Hälfte des Budgets', () => {
    const full = measure({ ...fx, layers: [{ ...osc }, { ...osc, source: 'wave', wave: 1 }, { source: 'fm', fm: 3, filter: 2 }, { source: 'grain', gDensity: 40, aS: 1, filter: 2 }] }, 8);
    const typical = measure({ ...fx, layers: [{ ...osc, unison: 3 }, { source: 'wave', aS: 1 }] }, 8);
    const pct = (x: number) => `${(x * 100).toFixed(1)} %`;
    console.info(`[synti] 8 Stimmen × 4 volle Schichten: Median ${pct(full.median)}, p99 ${pct(full.p99)} · 8 Stimmen × 2 Schichten: ${pct(typical.median)}, p99 ${pct(typical.p99)}`);
    expect(full.voices).toBe(8);
    expect(full.median).toBeLessThan(0.5);
    expect(typical.median).toBeLessThan(0.25);
  });
});
