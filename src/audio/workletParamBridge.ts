/**
 * audioMONASTRY · Worklet-Parameter-Fassade (AUDIO-P1-002 · aus `audioEngine` ausgelagert)
 * =====================================================================================
 * Bündelt die Steuerung der AudioWorklet-Nodes (effect/dsp/eq/mastering/
 * drumSynth) an einer Stelle. Die Fassade hält **keinen** Engine-Zustand:
 * die Node-Zugriffe, die Zeitquelle und die V2-Live-Spiegelung werden über
 * `WorkletParamBridgeDeps` hereingereicht. `audioEngine` delegiert nur noch.
 *
 * Verhalten unverändert: gleiche Nachrichten, gleiche Bypass-/Fallback-Pfade,
 * gleiche V2-Live-Spiegelung (AUDIO-P0-004).
 */

/**
 * Dynamik-Parameter (Kompressor/Gate/Dynamic EQ) - der Nachrichtenvertrag
 * zwischen App, Master-Kette und Worklet. Die Form lag wortgleich doppelt vor
 * (`workletParamBridge` und `utils/audioEngine`); sie liegt deshalb genau einmal
 * hier.
 */
export interface DynamicsParams {
  enabled?: boolean;
  compressor?: { threshold?: number; ratio?: number; attack?: number; release?: number; knee?: number; makeup?: number };
  gate?: { enabled?: boolean; threshold?: number; range?: number; attack?: number; hold?: number; release?: number; hysteresis?: number };
  dynEq?: { enabled?: boolean; freq?: number; q?: number; threshold?: number; ratio?: number; range?: number };
}

export interface WorkletParamBridgeDeps {
  getEffectNode(): AudioWorkletNode | null;
  setEffectNode(node: AudioWorkletNode): void;
  getDynamicsNode(): AudioWorkletNode | null;
  getDspNode(): AudioWorkletNode | null;
  getMasteringNode(): AudioWorkletNode | null;
  getEqNode(): AudioWorkletNode | null;
  getDrumSynthNode(): AudioWorkletNode | null;
  /** Roher AudioContext (inkl. Tone-Fallback) für die lazy effect-Node. */
  getRawContext(): BaseAudioContext | null;
  now(): number;
  mirrorDynamics(enabled: boolean, threshold: number, ratio: number, makeup: number): void;
  mirrorFx(wet: number, feedback: number, rate: number, depth: number): void;
  mirrorDsp(cutoff: number, resonance: number, depth: number, drive: number): void;
  mirrorMastering(threshold: number, ratio: number, makeup: number, ceiling: number): void;
}

const isConnected = (node: AudioWorkletNode | null): boolean =>
  !!(node && typeof (node as unknown as { connect?: unknown }).connect === 'function');

/** Flusht gesammelte Automation-Messages an den jeweiligen Worklet-Port. */
export class WorkletParamBridge {
  constructor(private readonly deps: WorkletParamBridgeDeps) {}

  flushAutomation(key: string, payload: unknown): void {
    const target = key.split(':')[0];
    const msg = payload as Record<string, unknown>;
    try {
      switch (target) {
        case 'dynamics': this.deps.getDynamicsNode()?.port?.postMessage(msg); break;
        case 'effect': this.deps.getEffectNode()?.port?.postMessage(msg); break;
        case 'dsp': this.deps.getDspNode()?.port?.postMessage(msg); break;
        case 'mastering': this.deps.getMasteringNode()?.port?.postMessage(msg); break;
        case 'eq': this.deps.getEqNode()?.port?.postMessage(msg); break;
      }
    } catch { /* Worklet nicht verfügbar – Coalescer verwirft den Batch */ }
  }

  setWorkletParam(name: string, value: number): void {
    const node = this.deps.getDspNode();
    if (!node || typeof (node as unknown as { parameters?: { get?: unknown } }).parameters?.get !== 'function') return;
    node.parameters.get(name)?.setValueAtTime(value, this.deps.now());
  }

  isDynamicsInsertReady(): boolean {
    return isConnected(this.deps.getDynamicsNode());
  }

  isEffectInsertReady(): boolean {
    return isConnected(this.deps.getEffectNode());
  }

  isDrumSynthReady(): boolean {
    return isConnected(this.deps.getDrumSynthNode());
  }

  /**
   * Dynamik-Parameter setzen (Kompressor/Gate/Dynamic EQ).
   * Ohne `enabled: true` bleibt der Insert im Bypass (Signal unverändert).
   */
  setDynamicsParams(params: DynamicsParams): void {
    try { this.deps.getDynamicsNode()?.port?.postMessage({ ...params }); } catch { /* noop */ }
    this.deps.mirrorDynamics(
      Boolean(params.enabled),
      params.compressor?.threshold ?? -18,
      params.compressor?.ratio ?? 3,
      params.compressor?.makeup ?? 0,
    );
  }

  /** Synthetische Drums triggern (kick/snare/hat). */
  triggerDrumSynth(kind: 'kick' | 'snare' | 'hat'): void {
    try { this.deps.getDrumSynthNode()?.port?.postMessage({ type: kind }); } catch { /* noop */ }
  }

  setEffectParam(p: { wet?: number; feedback?: number; rate?: number; depth?: number; bits?: number; sampleReduction?: number }): void {
    let node = this.deps.getEffectNode();
    if (!node) {
      // Fallback, falls setEffectParam vor Abschluss von init() aufgerufen
      // wurde (ensureInitialized wird nicht awaited).
      try {
        const rawCtx = this.deps.getRawContext();
        if (!rawCtx) return;
        node = new AudioWorkletNode(rawCtx, 'effect-processor', { numberOfInputs: 1, numberOfOutputs: 1 });
        this.deps.setEffectNode(node);
      } catch (e) {
        console.warn('[audioEngine] effect-worklet nicht verfügbar:', (e as Error).message);
        return;
      }
    }
    try { node.port.postMessage({ ...p }); } catch { /* noop */ }
    // AUDIO-P0-004: Effekt-Parameter in den hörbaren V2-Live-Pfad spiegeln.
    this.deps.mirrorFx(p.wet ?? 0, p.feedback ?? 0.6, p.rate ?? 0.5, p.depth ?? 0.5);
  }

  /** Task 11: Mastering-Limiter/Kompression steuern (masteringProcessor). */
  setMasteringParams(p: { threshold?: number; ratio?: number; knee?: number; attack?: number; release?: number; makeup?: number; ceiling?: number }): void {
    try { this.deps.getMasteringNode()?.port?.postMessage({ ...p }); } catch { /* Gain-Fallback */ }
    // AUDIO-P0-004: Mastering-Parameter in den V2-Live-Pfad spiegeln.
    this.deps.mirrorMastering(p.threshold ?? -14, p.ratio ?? 3, p.makeup ?? 1, p.ceiling ?? 0.98);
  }

  /** Task 10: DSP-Engine steuern (Phasenkorrektur, dynamisches Filter, Drive). */
  setDspParam(p: { phase?: number; filterCutoff?: number; resonance?: number; depth?: number; drive?: number }): void {
    try { this.deps.getDspNode()?.port?.postMessage({ ...p }); } catch { /* Gain-Fallback */ }
    // AUDIO-P0-004: DSP-Parameter in den V2-Live-Pfad spiegeln.
    this.deps.mirrorDsp(p.filterCutoff ?? 20000, p.resonance ?? 0.5, p.depth ?? 0, p.drive ?? 0);
  }
}
