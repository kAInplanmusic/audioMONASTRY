/**
 * audioMONASTRY · NativeAudioKit (V1-Ruhestand, ARCH-V2-001)
 * ============================================================
 * Tone-kompatible Teilmenge über nativer WebAudio-API.
 *
 * Im V2-only-Betrieb ist der Live-Audiopfad:
 *   V2StudioGraph / V2LiveSink / WorkletGraphRuntime (AudioWorklet)
 * Die hier nachgebildeten Tone-Klassen dienen ausschließlich als
 * Zustands-/Verdrahtungs-Facade für die bestehende `audioEngine`-API
 * (Kanalzug-Parameter, Mastering-Kette, Instrument-Fallbacks).
 *
 * Ohne nativen AudioContext (jsdom/Tests) arbeiten alle Klassen als
 * sichere No-Op-Zustandsobjekte.
 */

const hasWindow = typeof window !== 'undefined';
const AudioCtor: (typeof AudioContext) | undefined =
  hasWindow ? (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  : undefined;

let _ctx: AudioContext | null = null;
/**
 * Gewünschte Context-Optionen (latencyHint/sampleRate). Werden gesetzt, BEVOR
 * der erste Context erzeugt wird; greifen also auch dann, wenn der Context
 * erst später (durch Tone.start() oder lazy Zugriff) entsteht.
 * AUDIO-P1-012: vorher ging `context.latencyHint` nie an den Konstruktor.
 */
let _pendingOptions: AudioContextOptions = {};
let _ctxCreated = false;
/** RT-AUDIT-P1-012: Optionen, mit denen der laufende Context tatsächlich erzeugt wurde. */
let _ctxCreatedWith: AudioContextOptions = {};
/** RT-AUDIT-P1-012: true, wenn der Browser die gewünschten Optionen abgelehnt hat. */
let _ctxOptionsRejected = false;

/** Setzt die Context-Optionen. Wirkt nur, wenn noch KEIN Context existiert —
 * sampleRate/latencyHint sind nach der Erzeugung unveränderlich.
 * AUDIO-P1-012: vorher ging `context.latencyHint` nie an den Konstruktor.
 */
export function setContextOptions(options: AudioContextOptions): boolean {
  // RT-AUDIT-P1-012: Der Wunsch wird auch nach der Erzeugung gemerkt, damit die
  // Einstellungen ehrlich „gewählt, greift erst mit neuem Context“ anzeigen können.
  const next: AudioContextOptions = { ..._pendingOptions };
  // undefined = „Gerätestandard“ → Schlüssel entfernen statt undefined weiterreichen.
  for (const [k, v] of Object.entries(options) as [keyof AudioContextOptions, unknown][]) {
    if (v === undefined) delete next[k];
    else (next as Record<string, unknown>)[k] = v;
  }
  _pendingOptions = next;
  return !_ctxCreated;
}

/**
 * RT-AUDIT-P1-012: Kanonischer Name für `setContextOptions`. Die AudioSettings
 * (sampleRate, latencyHint) müssen VOR dem ersten `ensureCtx()` ankommen, weil
 * beide nach der Erzeugung unveränderlich sind. Rückgabe wie dort: true, wenn
 * die Optionen noch greifen (Context existiert noch nicht).
 */
export function configureContext(options: AudioContextOptions): boolean {
  return setContextOptions(options);
}

/** Liest die momentan gespeicherten Optionen aus (für Diagnose/Tests). */
export function getContextOptions(): AudioContextOptions {
  return { ..._pendingOptions };
}

/** Gibt an, ob der Context bereits erzeugt wurde (unveränderliche Optionen). */
export function isContextCreated(): boolean {
  return _ctxCreated;
}

// --- RT-AUDIT-P1-012-F1: Context zur Laufzeit ersetzen ----------------------
/** Abonnenten, die beim Context-Wechsel ihre Bindung neu aufbauen müssen. */
export type ContextReplacedHandler = (info: { previous: AudioContext | null; next: AudioContext | null }) => void;
const _replaceListeners = new Set<ContextReplacedHandler>();

/**
 * Registriert einen Handler, der bei jedem Context-Wechsel (replaceAudioContext)
 * gerufen wird. Liefert eine Abmelde-Funktion. Halter (Master-Stream, Mikrofon,
 * Recorder, Spatial, Provider) bauen ihre Bindung hier neu auf, statt auf den
 * alten Context zu zeigen.
 */
export function onContextReplaced(handler: ContextReplacedHandler): () => void {
  _replaceListeners.add(handler);
  return () => { _replaceListeners.delete(handler); };
}

/**
 * RT-AUDIT-P1-012-F1: schließt den laufenden Context, setzt den einmaligen
 * Erzeugungs-Zustand zurück und erzeugt sofort einen NEUEN Context (mit den
 * ggf. übergebenen Optionen). Vorher waren Sample-Rate/latencyHint für die
 * gesamte Sitzung eingefroren – eine spätere Wahl im Einstellungsdialog griff nie.
 */
export function replaceAudioContext(options?: AudioContextOptions): AudioContext | null {
  const previous = _ctx;
  try { void (previous as unknown as { close?: () => Promise<void> })?.close?.(); } catch { /* egal */ }
  _ctx = null;
  _ctxCreated = false;
  _ctxCreatedWith = {};
  _ctxOptionsRejected = false;
  if (options) setContextOptions(options);
  const next = ensureCtx();
  for (const handler of _replaceListeners) {
    try { handler({ previous, next }); } catch { /* ein Halter darf den Wechsel nicht blockieren */ }
  }
  return next;
}

function ensureCtx(): AudioContext | null {
  if (!_ctx && AudioCtor) {
    try {
      _ctx = new AudioCtor(_pendingOptions);
      _ctxCreated = true;
      _ctxCreatedWith = { ..._pendingOptions };
    } catch {
      // Fallback: Browser akzeptiert Optionen nicht (z. B. sampleRate 96k)
      try {
        _ctx = new AudioCtor();
        _ctxCreated = true;
        _ctxCreatedWith = {};
        _ctxOptionsRejected = Object.keys(_pendingOptions).length > 0;
      } catch {
        _ctx = null;
      }
    }
  }
  return _ctx;
}

/** RT-AUDIT-P1-012: Tatsächliche Werte des laufenden Contexts (null, solange keiner existiert). */
export function activeAudioContextInfo(): {
  sampleRate: number;
  latencyHint: AudioContextOptions['latencyHint'] | null;
  optionsRejected: boolean;
  baseLatencyMs: number;
  outputLatencyMs: number;
} | null {
  if (!_ctx) return null;
  const c = _ctx as AudioContext & { baseLatency?: number; outputLatency?: number };
  return {
    sampleRate: c.sampleRate,
    latencyHint: _ctxCreatedWith.latencyHint ?? null,
    optionsRejected: _ctxOptionsRejected,
    baseLatencyMs: Number.isFinite(c.baseLatency) ? (c.baseLatency as number) * 1000 : 0,
    outputLatencyMs: Number.isFinite(c.outputLatency) ? (c.outputLatency as number) * 1000 : 0,
  };
}

// ---------------------------------------------------------------------------
// Param / Node-Basis
// ---------------------------------------------------------------------------

class Param {
  value: number;
  constructor(value = 0) {
    this.value = value;
  }
  setTargetAtTime(v: number, _time?: number, _tc?: number): this {
    this.value = v;
    return this;
  }
  setValueAtTime(v: number, _time?: number): this {
    this.value = v;
    return this;
  }
  exponentialRampToValueAtTime(v: number, _time?: number): this {
    this.value = v;
    return this;
  }
  rampTo(v: number, _time?: number): this {
    this.value = v;
    return this;
  }
  linearRampTo(v: number, _time?: number): this {
    this.value = v;
    return this;
  }
  cancelScheduledValues(_time?: number): this {
    return this;
  }
}

class NodeBase {
  volume = new Param(0);
  pan = new Param(0);
  frequency = new Param(440);
  gain = new Param(0);
  Q = new Param(0);
  detune = new Param(0);
  wet = new Param(0);
  feedback = new Param(0);
  delayTime = new Param(0);
  threshold = new Param(0);
  ratio = new Param(1);
  attack = new Param(0.01);
  release = new Param(0.1);
  knee = new Param(0);
  type = 'default';

  constructor(..._args: unknown[]) {
    void _args;
  }

  connect(_dest?: unknown): this {
    return this;
  }
  disconnect(_dest?: unknown): this {
    return this;
  }
  chain(..._nodes: unknown[]): this {
    return this;
  }
  start(_time?: number): this {
    return this;
  }
  stop(_time?: number): this {
    return this;
  }
  dispose(): this {
    return this;
  }
  set(_opts?: unknown): this {
    return this;
  }
  toDestination(): this {
    return this;
  }
  sync(): this {
    return this;
  }
  unsync(): this {
    return this;
  }
  triggerAttackRelease(_note?: unknown, _duration?: unknown, _time?: number, _velocity?: number): this {
    return this;
  }
  triggerAttack(_note?: unknown, _time?: number): this {
    return this;
  }
  triggerRelease(_time?: number): this {
    return this;
  }
}

class Volume extends NodeBase {}
class Gain extends NodeBase {}
class Panner extends NodeBase {}
class FeedbackDelay extends NodeBase {}
class Compressor extends NodeBase {
  constructor(opts?: Record<string, number>) {
    super();
    if (opts) {
      if (opts.threshold !== undefined) this.threshold.value = opts.threshold;
      if (opts.ratio !== undefined) this.ratio.value = opts.ratio;
      if (opts.attack !== undefined) this.attack.value = opts.attack;
      if (opts.release !== undefined) this.release.value = opts.release;
      if (opts.knee !== undefined) this.knee.value = opts.knee;
    }
  }
}
class Limiter extends NodeBase {
  constructor(threshold?: number) {
    super();
    if (threshold !== undefined) this.threshold.value = threshold;
  }
}
class MultibandCompressor extends NodeBase {
  low = new NodeBase();
  mid = new NodeBase();
  high = new NodeBase();
  constructor(_opts?: unknown) {
    super();
  }
}
class Filter extends NodeBase {
  constructor(freq?: number | Record<string, unknown>, type = 'lowpass', _rolloff?: number) {
    super();
    if (typeof freq === 'number') {
      this.frequency.value = freq;
      this.type = type;
    } else if (freq && typeof freq === 'object') {
      const o = freq as Record<string, unknown>;
      if (typeof o.frequency === 'number') this.frequency.value = o.frequency;
      if (typeof o.type === 'string') this.type = o.type;
      if (typeof o.Q === 'number') this.Q.value = o.Q;
    }
  }
}
class Analyser extends NodeBase {
  input = new Gain(1);
  size = 256;
  constructor(_type?: string, size?: number) {
    super();
    if (size) this.size = size;
  }
  getValue(): Float32Array {
    return new Float32Array(this.size);
  }
}

// ---------------------------------------------------------------------------
// Synths / Quellen (V2-Fallback-Pfade, im V2-Betrieb nicht im Live-Signalweg)
// ---------------------------------------------------------------------------

class Oscillator extends NodeBase {
  constructor(freq?: number | OscillatorType, type: OscillatorType = 'sine') {
    super();
    if (typeof freq === 'number') this.frequency.value = freq;
    else if (typeof freq === 'string') this.type = freq;
    this.type = type;
  }
}
class Noise extends NodeBase {
  constructor(type = 'white') {
    super();
    this.type = type;
  }
}
class AmplitudeEnvelope extends NodeBase {
  constructor(attack = 0.01, _decay = 0.1, sustain = 0.5, release = 0.1) {
    super();
    this.attack.value = attack;
    this.release.value = release;
    this.gain.value = sustain;
  }
}
class SynthBase extends NodeBase {
  constructor(opts?: unknown) {
    super();
    void opts;
  }
}
class Synth extends SynthBase {}
class MembraneSynth extends SynthBase {}
class MetalSynth extends SynthBase {}
class NoiseSynth extends SynthBase {}
class MonoSynth extends SynthBase {}

class Player extends NodeBase {
  autostart = false;
  private _buffer: AudioBuffer | undefined;
  readonly buffer = {
    get: (): AudioBuffer | undefined => this._buffer,
    set: (b: AudioBuffer) => {
      this._buffer = b;
    },
  };
  constructor(bufferOrUrl?: unknown) {
    super();
    if (bufferOrUrl instanceof ToneAudioBuffer) {
      const b = bufferOrUrl.get();
      if (b) this._buffer = b;
    } else if (bufferOrUrl && typeof bufferOrUrl === 'object' && 'get' in (bufferOrUrl as object)) {
      const b = (bufferOrUrl as { get(): AudioBuffer | undefined }).get();
      if (b) this._buffer = b;
    }
  }
}

// ---------------------------------------------------------------------------
// ToneAudioBuffer (nativer decodeAudioData)
// ---------------------------------------------------------------------------

class ToneAudioBuffer {
  private buf: AudioBuffer | undefined;
  constructor(url?: string, onload?: (b: ToneAudioBuffer) => void, onerror?: (e?: unknown) => void) {
    if (url) {
      void this.load(url).then(() => onload?.(this)).catch((e) => onerror?.(e));
    } else {
      queueMicrotask(() => onload?.(this));
    }
  }
  get(): AudioBuffer | undefined {
    return this.buf;
  }
  set(buf: AudioBuffer): this {
    this.buf = buf;
    return this;
  }
  async load(url: string): Promise<this> {
    const ctx = ensureCtx();
    if (!ctx || typeof fetch !== 'function') {
      throw new Error('Kein AudioContext zum Dekodieren verfügbar');
    }
    const res = await fetch(url);
    const ab = await res.arrayBuffer();
    this.buf = await ctx.decodeAudioData(ab);
    return this;
  }
}

// ---------------------------------------------------------------------------
// Transport / Context
// ---------------------------------------------------------------------------

let _transportStart = 0;
let _transportSeconds = 0;
let _transportRunning = false;

const Transport = {
  bpm: new Param(120),
  state: 'stopped',
  position: '0:0:0',
  get seconds(): number {
    return _transportRunning && _ctx ? _ctx.currentTime - _transportStart + _transportSeconds : _transportSeconds;
  },
  set seconds(v: number) {
    _transportSeconds = v;
    _transportStart = _ctx?.currentTime ?? 0;
  },
  start(): void {
    _transportRunning = true;
    _transportStart = _ctx?.currentTime ?? 0;
    Transport.state = 'started';
  },
  stop(): void {
    _transportRunning = false;
    Transport.state = 'stopped';
  },
  pause(): void {
    _transportRunning = false;
    Transport.state = 'paused';
  },
  scheduleRepeat(): void {},
  scheduleOnce(cb: () => void, time?: number): void {
    const delaySec = Math.max(0, (time ?? 0) - context.currentTime);
    if (typeof setTimeout === 'function') {
      setTimeout(cb, Math.min(30_000, Math.max(0, delaySec * 1000)));
    } else {
      cb();
    }
  },
  cancel(): void {},
};

const context = {
  get rawContext(): AudioContext | null {
    return ensureCtx();
  },
  get currentTime(): number {
    return _ctx?.currentTime ?? 0;
  },
  get sampleRate(): number {
    return _ctx?.sampleRate ?? 48000;
  },
  get state(): string {
    return _ctx?.state ?? 'closed';
  },
  get destination(): AudioNode | Record<string, never> {
    return _ctx?.destination ?? {};
  },
  lookAhead: 0.1,
  latencyHint: 'interactive' as AudioContextLatencyCategory | string,
  async resume(): Promise<void> {
    const ctx = ensureCtx();
    if (ctx && ctx.state === 'suspended') {
      try {
        await ctx.resume();
      } catch {
        /* Autoplay-Gate */
      }
    }
  },
  createMediaStreamSource(stream: MediaStream): MediaStreamAudioSourceNode | null {
    const ctx = ensureCtx();
    return ctx ? ctx.createMediaStreamSource(stream) : null;
  },
};

function now(): number {
  return context.currentTime;
}

async function start(): Promise<void> {
  // AUDIO-P1-012: Context mit den gespeicherten Optionen erzeugen,
  // nicht mit Default-Optionen. `context.latencyHint` ist nur ein
  // Schreib-Spiegel — die echten Optionen liegen in _pendingOptions.
  ensureCtx();
  await context.resume();
}

function getContext(): typeof context {
  return context;
}

// AUDIO-P1-012: Destination ist JETZT LAZY. Vorher war es eine IIFE, die
// `ensureCtx()` BEIM MODUL-IMPORT aufrief — der Context entstand also mit
// Default-Einstellungen, bevor irgendeine Komponente Settings setzen konnte.
// Einmal erzeugt, ist ein AudioContext unveränderlich; der lazy-Zugriff
// stellt sicher, dass die Optionen (latencyHint/sampleRate) eingehalten werden.
const Destination: AudioNode | Record<string, never> = new Proxy(
  {} as AudioNode,
  {
    get(_target, prop) {
      const ctx = ensureCtx();
      return ctx ? (ctx.destination as unknown as AudioNode)[prop as keyof AudioNode] : undefined;
    },
  }
);

// ---------------------------------------------------------------------------
// Frequenz-Umrechnung (MIDI + Notennamen)
// ---------------------------------------------------------------------------

const NOTE_INDEX: Record<string, number> = {
  C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5,
  'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11,
};

const MIDI_MIN = 0;
const MIDI_MAX = 127;

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

function clampMidi(midi: number): number {
  return Math.max(MIDI_MIN, Math.min(MIDI_MAX, midi));
}

/**
 * 'C4' → 60, 'Bb4' → 70. Schluessel normalisieren: Buchstabe gross,
 * Vorzeichen klein (vorher wurde 'Bb4' zu 'BB4' und fiel auf C4 zurueck).
 * Unbekannte Namen und Namen ausserhalb 0..127 ergeben A4 (69) bzw. den Rand.
 */
function noteNameToMidi(note: string): number {
  const m = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(String(note).trim());
  if (!m) return 69;
  const letter = m[1].toUpperCase();
  const key = letter + m[2];
  const pc = NOTE_INDEX[key];
  if (pc === undefined) return 69;
  const midi = (Number(m[3]) + 1) * 12 + pc;
  return Number.isFinite(midi) ? clampMidi(midi) : 69;
}

class FrequencyImpl {
  private midi: number;
  /**
   * AUDIO-2026-11-06-002: MIDI-Wert immer endlich und im Bereich 0..127 halten.
   * Vorher lieferte `Frequency(-440)` (log2 aus negativer Zahl) NaN und
   * `Frequency(1e9)` einen Wert jenseits jeder Audio-Rate; beides vergiftet
   * nachgelagerte Knoten. Zu tiefe/ungueltige Frequenzen liegen jetzt auf
   * MIDI 0 (8,18 Hz), zu hohe auf MIDI 127 (12543,85 Hz).
   */
  constructor(note: string | number, unit?: string) {
    if (typeof note === 'number') {
      if (!Number.isFinite(note)) {
        this.midi = MIDI_MIN;
      } else if (unit === 'midi') {
        this.midi = clampMidi(note);
      } else if (note <= 0) {
        this.midi = MIDI_MIN;
      } else {
        this.midi = clampMidi(69 + 12 * Math.log2(note / 440));
      }
    } else {
      this.midi = noteNameToMidi(note);
    }
  }
  toFrequency(): number {
    return midiToFreq(this.midi);
  }
}

/** Tone-kompatibel: `Tone.Frequency(note, unit)` ohne `new`. */
function Frequency(note: string | number, unit?: string): FrequencyImpl {
  return new FrequencyImpl(note, unit);
}

/** Tone-kompatibel: `Tone.Time('1m').toSeconds()` (Bar-Länge bei aktuellem BPM). */
function Time(value: string): { toSeconds(): number } {
  const m = /^(\d*\.?\d+)\s*(m|s|n|t)$/.exec(String(value).trim());
  if (m) {
    const amount = Number(m[1] || 1);
    const unit = m[2];
    const bpm = Transport.bpm.value || 120;
    const beatSec = 60 / bpm;
    if (unit === 'm') return { toSeconds: () => amount * beatSec * 4 };
    if (unit === 'n') return { toSeconds: () => amount * beatSec * (1 / 4) };
    if (unit === 't') return { toSeconds: () => amount * beatSec * (1 / 3) };
    return { toSeconds: () => amount };
  }
  return { toSeconds: () => 60 / (Transport.bpm.value || 120) * 4 };
}

// ---------------------------------------------------------------------------
// Tone-kompatible Typen (für nativeAudioKit Fallback)
// ---------------------------------------------------------------------------

export type FilterType = 'lowpass' | 'highpass' | 'bandpass' | 'allpass' | 'lowshelf' | 'highshelf' | 'peaking' | 'notch' | 'bandreject';

export {
  // Klassen
  NodeBase,
  Param,
  Volume,
  Gain,
  Panner,
  Filter,
  FeedbackDelay,
  Compressor,
  Limiter,
  MultibandCompressor,
  Analyser,
  Oscillator,
  Noise,
  AmplitudeEnvelope,
  Synth,
  MembraneSynth,
  MetalSynth,
  NoiseSynth,
  MonoSynth,
  Player,
  ToneAudioBuffer,
  Frequency,
  Time,
  // Laufzeit
  context,
  Transport,
  Destination,
  now,
  start,
  getContext,
};