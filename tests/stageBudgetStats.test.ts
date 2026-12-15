import { beforeEach, expect, it } from 'vitest';
import { recordStageBudget, resetStageBudgetStats, stageBudgetSnapshot } from '../src/core/audio/live/stageBudgetStats';

// TODO K1 (a): perforMONK shows only measured insert times, otherwise "nicht gemessen".
beforeEach(() => resetStageBudgetStats());

it('starts without a report and records "no fine timer" without numbers', () => {
  expect(stageBudgetSnapshot().available).toBeNull();
  recordStageBudget({ type: 'stage-budget', available: false, budgetMs: 0.6, plugins: ['eq'], lastMs: new Float64Array([1]), maxMs: new Float64Array([1]), overruns: new Int32Array([1]) });
  expect(stageBudgetSnapshot()).toEqual({ available: false, budgetMs: 0, stages: [] });
});

it('records measured values per insert and ignores invalid reports', () => {
  recordStageBudget({ type: 'stage-budget', available: true, budgetMs: 0.667, plugins: ['eq', 'master'], lastMs: new Float64Array([0.01, 0.2]), maxMs: new Float64Array([0.05, 0.9]), overruns: new Int32Array([0, 3]) });
  expect(stageBudgetSnapshot().stages).toEqual([{ plugin: 'eq', lastMs: 0.01, maxMs: 0.05, overruns: 0 }, { plugin: 'master', lastMs: 0.2, maxMs: 0.9, overruns: 3 }]);
  recordStageBudget({ type: 'stage-budget', available: true, budgetMs: 0.667, plugins: ['eq'], lastMs: [NaN], maxMs: [0], overruns: [0] });
  expect(stageBudgetSnapshot().stages).toHaveLength(2);
});
