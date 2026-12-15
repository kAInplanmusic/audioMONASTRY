/**
 * audioMONASTRY · pluginTimeBudget (TODO K1 a)
 * =============================================
 * Zeitbudget je Plugin-Knoten im Audio-Thread.
 *
 * Ehrliche Grenze: Im AudioWorkletGlobalScope gibt es keinen garantierten
 * Feintimer. `currentTime`/`currentFrame` sind Audio-Zeit (springen je Block,
 * messen keine Rechenzeit), `Date.now()` hat 1 ms Auflösung – bei 128 Frames
 * (2,67 ms @48 kHz) unbrauchbar. Darum misst dieses Modul nur, wenn ein
 * Feintimer (`performance.now`) vorhanden ist und seine beobachtete Auflösung
 * unter `MAX_CLOCK_RESOLUTION_MS` liegt. Sonst bleibt die Messung aus und
 * `available === false` – nie eine geschätzte Zahl. Ohne Timer bleibt die
 * Blocklücken-Messung des Prozessors (`currentFrame`) der einzige Deadline-
 * Nachweis, und der nur für die Summe, nicht je Plugin.
 *
 * Budget je Knoten = Anteil `share` der Blockdauer. Gezählt werden
 * Überschreitungen und der Höchstwert; alles vorallokiert.
 */

export const MAX_CLOCK_RESOLUTION_MS = 0.1;
/** Standardanteil eines Knotens an der Blockdauer. */
export const DEFAULT_NODE_BUDGET_SHARE = 0.25;

export type Clock = () => number;

/**
 * Liefert einen brauchbaren Feintimer oder null. Die Auflösung wird empirisch
 * geprüft (kleinster Schritt ungleich 0 über einige Abfragen); vergröberte
 * Timer (Spectre-Schutz, 1 ms) werden abgelehnt.
 */
export function resolveFineClock(candidate: unknown = (globalThis as { performance?: { now?: unknown } }).performance): Clock | null {
  const perf = candidate as { now?: () => number } | null | undefined;
  if (!perf || typeof perf.now !== 'function') return null;
  const now = (): number => perf.now!();
  let last = now();
  let minStep = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 2000 && minStep === Number.POSITIVE_INFINITY; i++) {
    const t = now();
    if (!Number.isFinite(t)) return null;
    if (t > last) minStep = t - last;
    last = t;
  }
  return minStep <= MAX_CLOCK_RESOLUTION_MS ? now : null;
}

export class PluginTimeBudget {
  readonly available: boolean;
  private readonly clock: Clock | null;
  private budgetMs: number;
  private readonly share: number;
  readonly overruns: Int32Array;
  readonly maxMs: Float64Array;
  readonly lastMs: Float64Array;
  private readonly startedAt: Float64Array;

  constructor(slots: number, clock: Clock | null, sampleRate: number, blockSize = 128, share = DEFAULT_NODE_BUDGET_SHARE) {
    this.clock = clock;
    this.available = clock !== null;
    this.share = share;
    this.budgetMs = (blockSize / sampleRate) * 1000 * share;
    this.overruns = new Int32Array(slots);
    this.maxMs = new Float64Array(slots);
    this.lastMs = new Float64Array(slots);
    this.startedAt = new Float64Array(slots);
  }

  get nodeBudgetMs(): number { return this.budgetMs; }

  /** Blockgröße/Rate geändert → Budget neu (kein Hot-Path-Fall). */
  setBlock(sampleRate: number, blockSize: number): void {
    this.budgetMs = (blockSize / sampleRate) * 1000 * this.share;
  }

  begin(slot: number): void {
    if (this.clock) this.startedAt[slot] = this.clock();
  }

  end(slot: number): void {
    if (!this.clock) return;
    const dt = this.clock() - this.startedAt[slot];
    this.lastMs[slot] = dt;
    if (dt > this.maxMs[slot]) this.maxMs[slot] = dt;
    if (dt > this.budgetMs) this.overruns[slot]++;
  }

  reset(): void {
    this.overruns.fill(0);
    this.maxMs.fill(0);
    this.lastMs.fill(0);
  }
}
