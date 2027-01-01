/**
 * dropMONK · Live-Performance (Vorbild: Neuzeit DROP, einfacher)
 * --------------------------------------------------------------
 * Ein Zyklus in Takten. Snapshot speichert den Stand. Jump blendet jetzt
 * dorthin über. Drop setzt hart am Zyklusende, und bricht einen laufenden Jump ab.
 */

export const CYCLE_BARS = [1, 2, 4, 8, 16] as const;
export type CycleBars = (typeof CYCLE_BARS)[number];

export interface Snapshot {
  id: number;
  name: string;
  values: Record<string, number>;
}

export interface Jump {
  toId: number;
  bars: number;
  startedAtBeat: number;
}

export interface ArmedDrop {
  toId: number;
  atBeat: number;
  repeat: boolean;
}

export interface PerformanceState {
  cycleBars: CycleBars;
  snapshots: Snapshot[];
  selectedId: number | null;
  jump: Jump | null;
  drop: ArmedDrop | null;
}

export function emptyPerformance(): PerformanceState {
  return { cycleBars: 8, snapshots: [], selectedId: null, jump: null, drop: null };
}

export function cycleBeats(bars: number, beatsPerBar = 4): number {
  return Math.max(1, bars) * beatsPerBar;
}

/** Nächster Zyklus-Anfang streng nach `nowBeat`. */
export function nextCycleBeat(nowBeat: number, cycleBars: number, beatsPerBar = 4): number {
  const cycle = cycleBeats(cycleBars, beatsPerBar);
  return Math.ceil((nowBeat + 1e-6) / cycle) * cycle;
}

export function saveSnapshot(state: PerformanceState, id: number, name: string, values: Record<string, number>): PerformanceState {
  const snap: Snapshot = { id, name, values: { ...values } };
  const snapshots = state.snapshots.some((s) => s.id === id)
    ? state.snapshots.map((s) => (s.id === id ? snap : s))
    : [...state.snapshots, snap];
  return { ...state, snapshots, selectedId: id };
}

export function jumpTo(state: PerformanceState, nowBeat: number): PerformanceState {
  if (state.selectedId == null) return state;
  return {
    ...state,
    drop: null,
    jump: { toId: state.selectedId, bars: state.cycleBars, startedAtBeat: nowBeat },
  };
}

export function armDrop(state: PerformanceState, nowBeat: number, repeat = false, beatsPerBar = 4): PerformanceState {
  if (state.selectedId == null) return state;
  return {
    ...state,
    jump: null,
    drop: { toId: state.selectedId, atBeat: nextCycleBeat(nowBeat, state.cycleBars, beatsPerBar), repeat },
  };
}

export function jumpProgress(jump: Jump, nowBeat: number, beatsPerBar = 4): number {
  const span = cycleBeats(jump.bars, beatsPerBar);
  if (span <= 0) return 1;
  return Math.max(0, Math.min(1, (nowBeat - jump.startedAtBeat) / span));
}

export function mixValues(from: Record<string, number>, to: Record<string, number>, t: number): Record<string, number> {
  const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
  const out: Record<string, number> = {};
  for (const key of keys) {
    const a = from[key] ?? 0;
    const b = to[key] ?? 0;
    out[key] = a + (b - a) * t;
  }
  return out;
}

export interface StepResult {
  state: PerformanceState;
  values: Record<string, number>;
  fired: Snapshot | null;
  jumpLeft: number;
  dropInBeats: number | null;
}

/** Ein Simulationsschritt. Drop gewinnt am Zyklusende und beendet den Jump. */
export function step(state: PerformanceState, nowBeat: number, current: Record<string, number>, beatsPerBar = 4): StepResult {
  let next = state;
  let fired: Snapshot | null = null;
  if (next.drop && nowBeat + 1e-6 >= next.drop.atBeat) {
    fired = next.snapshots.find((s) => s.id === next.drop!.toId) ?? null;
    const again = next.drop.repeat
      ? { ...next.drop, atBeat: nextCycleBeat(next.drop.atBeat, next.cycleBars, beatsPerBar) }
      : null;
    next = { ...next, drop: again, jump: null, selectedId: fired?.id ?? next.selectedId };
    if (fired) current = { ...fired.values };
  }
  let values = current;
  let jumpLeft = 0;
  if (next.jump) {
    const target = next.snapshots.find((s) => s.id === next.jump!.toId);
    const t = jumpProgress(next.jump, nowBeat, beatsPerBar);
    if (target) values = mixValues(current, target.values, t);
    jumpLeft = 1 - t;
    if (t >= 1) next = { ...next, jump: null };
  }
  const dropInBeats = next.drop ? Math.max(0, next.drop.atBeat - nowBeat) : null;
  return { state: next, values, fired, jumpLeft, dropInBeats };
}
