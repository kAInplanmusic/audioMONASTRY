import type { MainProcessorSnapshot, ProcessorConfig } from './backendMainProcessors';

type Parameters = Record<string, unknown>;
type State = Record<string, Parameters>;
interface Entry { due: number; state: State }
/** Folgen zwei Stände so dicht, ist es eine Bewegung (der Halter sendet beim Ziehen alle 100 ms). */
const MOVE_SECONDS = 0.16;
const LEAD_WINDOW_SECONDS = 0.25;
const isRecord = (v: unknown): v is Parameters => !!v && typeof v === 'object' && !Array.isArray(v);

/** Zahlen zwischen zwei Ständen; alles andere bleibt beim ersten, bis der zweite dran ist. */
function between(a: unknown, b: unknown, t: number): unknown {
  if (typeof a === 'number' && typeof b === 'number') return a + (b - a) * t;
  if (!isRecord(a) || !isRecord(b)) return a;
  const out: Parameters = {};
  for (const key of Object.keys(a)) out[key] = between(a[key], b[key], t);
  return out;
}

/**
 * Einstellungen im Takt des Tons. Der Ton des Pults kommt mit rund 1 s Vorlauf an; eine Einstellung,
 * die im selben Moment eintrifft, gehört zu dem Ton, der gerade eintrifft – nicht zu dem, der gerade
 * gerechnet wird. Sie gilt deshalb erst nach demselben Vorlauf; sonst wirkte jeder Fader im Main eine
 * Sekunde vor seiner Musik. Zwischen dicht folgenden Ständen des Pults läuft der Wert gleichmäßig.
 *
 * Sofort gelten: aktiv/Berechtigung (Widerruf darf nie warten) und der Main-Pegel (Notgriff).
 */
export class SettingsTimeline {
  private latest: MainProcessorSnapshot;
  private current: Entry;
  private queue: Entry[] = [];
  private key: string;
  private lead = { from: 0, now: 0, before: 0 };
  private view: MainProcessorSnapshot | null = null;

  constructor(private readonly sampleRate: number, initial: MainProcessorSnapshot) {
    this.latest = initial;
    this.current = { due: 0, state: SettingsTimeline.stateOf(initial) };
    this.key = JSON.stringify(this.current.state);
  }
  private static stateOf(snapshot: MainProcessorSnapshot): State {
    return Object.fromEntries(Object.entries(snapshot).map(([id, config]) => {
      const parameters = (config as ProcessorConfig).parameters ?? {}, { masterLevel: _now, ...rest } = parameters;
      return [id, id === 'mixer' ? rest : parameters];
    }));
  }
  /** Ton des Pults eingetroffen: `end` ist sein letztes Frame, `frame` der Stand des Mischers. */
  noteAudio(end: number, frame: number): void {
    this.rollLead(frame);
    this.lead.now = Math.max(this.lead.now, end - frame);
  }
  private rollLead(frame: number): void {
    const window = this.sampleRate * LEAD_WINDOW_SECONDS, passed = frame - this.lead.from;
    if (passed < window) return;
    this.lead = { from: frame, now: 0, before: passed < 2 * window ? this.lead.now : 0 };
  }
  push(snapshot: MainProcessorSnapshot, frame: number): void {
    this.latest = snapshot; this.view = null;
    const state = SettingsTimeline.stateOf(snapshot), key = JSON.stringify(state);
    if (key === this.key) return;
    this.key = key;
    this.rollLead(frame);
    // Reihenfolge bleibt, auch wenn der Vorlauf inzwischen kürzer ist.
    const due = Math.max(frame + this.lead.now, frame + this.lead.before, this.queue.at(-1)?.due ?? this.current.due);
    this.queue.push({ due, state });
  }
  /** Stand für den Block ab `frame`. */
  at(frame: number, frames: number): MainProcessorSnapshot {
    while (this.queue.length && this.queue[0].due <= frame) { this.current = this.queue.shift()!; this.view = null; }
    const next = this.queue[0], span = next ? next.due - this.current.due : 0;
    const moving = !!next && span <= this.sampleRate * MOVE_SECONDS;
    if (this.view && !moving) return this.view;
    const out: MainProcessorSnapshot = {};
    for (const [id, config] of Object.entries(this.latest) as [keyof MainProcessorSnapshot, ProcessorConfig][]) {
      let parameters = this.current.state[id] ?? config.parameters ?? {};
      if (id === 'mixer') {
        if (moving && next.state.mixer) parameters = between(parameters, next.state.mixer, Math.min(1, (frame + frames - this.current.due) / span)) as Parameters;
        if (config.parameters && 'masterLevel' in config.parameters) parameters = { ...parameters, masterLevel: config.parameters.masterLevel };
      }
      out[id] = { ...config, parameters };
    }
    this.view = moving ? null : out;
    return out;
  }
}
