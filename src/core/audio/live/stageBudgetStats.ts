/**
 * TODO K1 (a): Zeitbudget je Master-Insert (EQ/DSP/FX/Mastering) für perforMONK.
 * Der V2-Sink-Prozessor meldet etwa einmal je Sekunde die Messwerte aus
 * `PluginTimeBudget` (`stage-budget`). Ohne Feintimer im Worklet meldet er
 * einmal `available: false` – dann zeigt perforMONK „nicht gemessen“, nie eine
 * Schätzung. Reiner Anzeigezustand im Speicher dieses Geräts.
 */
export interface StageBudgetRow { plugin: string; lastMs: number; maxMs: number; overruns: number }
export interface StageBudgetSnapshot {
  /** null = noch keine Meldung; false = kein Feintimer im Worklet (nicht gemessen). */
  available: boolean | null;
  budgetMs: number;
  stages: StageBudgetRow[];
}

let current: StageBudgetSnapshot = { available: null, budgetMs: 0, stages: [] };

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** Worklet-Meldung aufnehmen; ungültige Meldungen werden ignoriert. */
export function recordStageBudget(msg: unknown): void {
  const m = msg as { available?: unknown; budgetMs?: unknown; plugins?: unknown; lastMs?: unknown; maxMs?: unknown; overruns?: unknown } | null;
  if (!m || typeof m.available !== 'boolean') return;
  if (!m.available) { current = { available: false, budgetMs: 0, stages: [] }; return; }
  const budgetMs = num(m.budgetMs);
  const plugins = Array.isArray(m.plugins) ? m.plugins : null;
  const last = m.lastMs as ArrayLike<unknown> | undefined, max = m.maxMs as ArrayLike<unknown> | undefined, over = m.overruns as ArrayLike<unknown> | undefined;
  if (budgetMs === null || !plugins || !last || !max || !over) return;
  const stages: StageBudgetRow[] = [];
  for (let i = 0; i < plugins.length; i++) {
    const plugin = plugins[i], l = num(last[i]), x = num(max[i]), o = num(over[i]);
    if (typeof plugin !== 'string' || l === null || x === null || o === null) return;
    stages.push({ plugin: plugin.slice(0, 32), lastMs: l, maxMs: x, overruns: Math.floor(o) });
  }
  current = { available: true, budgetMs, stages };
}

export function stageBudgetSnapshot(): StageBudgetSnapshot { return current; }

/** Nur für Tests. */
export function resetStageBudgetStats(): void { current = { available: null, budgetMs: 0, stages: [] }; }
