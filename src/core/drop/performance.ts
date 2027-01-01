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


export const MAX_TARGETS = 8;
export const CLIP_COUNT = 16;

export interface MacroTarget {
  key: string;
  min: number;
  max: number;
  curve: 'linear' | 'exp';
}

/** Ein Regler, bis zu acht Ziele. */
export function applyMacro(value: number, targets: MacroTarget[]): Record<string, number> {
  const t = Math.max(0, Math.min(1, value));
  const out: Record<string, number> = {};
  for (const target of targets.slice(0, MAX_TARGETS)) {
    const shaped = target.curve === 'exp' ? t * t : t;
    out[target.key] = target.min + (target.max - target.min) * shaped;
  }
  return out;
}

export interface Motion {
  /** Abgetastete Werte 0..1 über den Zyklus. */
  samples: number[];
  loop: boolean;
}

export function recordPoint(motion: Motion, t: number, value: number): Motion {
  const n = Math.max(2, motion.samples.length);
  const i = Math.max(0, Math.min(n - 1, Math.round(t * (n - 1))));
  const samples = motion.samples.slice();
  samples[i] = Math.max(0, Math.min(1, value));
  return { ...motion, samples };
}

export function motionAt(motion: Motion, t: number): number {
  const n = motion.samples.length;
  if (n === 0) return 0;
  const x = motion.loop ? ((t % 1) + 1) % 1 : Math.max(0, Math.min(1, t));
  const pos = x * (n - 1);
  const i = Math.floor(pos);
  const f = pos - i;
  const a = motion.samples[i] ?? 0;
  const b = motion.samples[Math.min(n - 1, i + 1)] ?? a;
  return a + (b - a) * f;
}

export interface Clip {
  id: number;
  name: string;
  snapshotId: number;
}

export function launchClip(state: PerformanceState, clip: Clip, nowBeat: number, beatsPerBar = 4): PerformanceState {
  return armDrop({ ...state, selectedId: clip.snapshotId }, nowBeat, false, beatsPerBar);
}


/** Was der DJ hört: Jump sofort und weich, Drop hart auf dem Zyklus. */
export function djCue(intent: 'jump' | 'drop', cycleBars: number): { quantizeBeats: number; fadeBars: number; label: string } {
  if (intent === 'jump') {
    return { quantizeBeats: 0, fadeBars: Math.max(1, cycleBars), label: `Jump jetzt, ${cycleBars} Takte` };
  }
  return { quantizeBeats: Math.max(1, cycleBars) * 4, fadeBars: 1, label: `Drop auf dem nächsten ${cycleBars}er` };
}
