import type { PluginState } from '../types';
import type {
  PluginAudioBlock,
  PluginCommand,
  PluginInterface,
  PluginManifest,
  PluginParameterValue,
  PluginRuntimeContext,
  PluginSnapshot,
} from '../plugin_interface';
import type { IAudioBackend } from '../../core/interfaces';
import { clockBridge } from '../../core/drop';
import { planSyncTrigger, type SyncTriggerPlan } from '../../core/audio/live/syncTrigger';
import { isPluginSynced, isSyncPlugin } from '../../core/session/pluginSync';
import { audioEngineBackend } from '../../core/audio/AudioEngineBackend';

const PLUGIN_STATES: readonly PluginState[] = ['OFF', 'AUTO_AI', 'PRO'];

/**
 * Gemeinsame Basis aller 16 kanonischen Plugin-Adapter.
 *
 * Invarianten:
 * - OFF ist immer ein transparenter Bypass (kein Audioeingriff).
 * - `process()` ist synchron und echtzeit-sicher.
 * - Netzwerk, AI, Storage und React-State sind außerhalb von `process()`.
 * - Locking wird vor mutierenden Aktionen geprüft.
 * - Snapshot/Restore ist deterministisch.
 * - `dispose()` ist idempotent.
 */
export abstract class BasePluginAdapter implements PluginInterface {
  protected context: PluginRuntimeContext | null = null;
  protected parameters: Record<string, number | string | boolean> = {};
  /** Zusatzdaten des Snapshots (z. B. `suite` von dsp/master) – `snapshot()` gibt sie unverändert zurück. */
  private data?: PluginSnapshot['data'];
  protected disposed = false;
  protected syncEnabled = true;
  private scheduledSyncId?: string;
  private syncStartTimeout?: ReturnType<typeof setTimeout>;
  private dryBuffer: Float32Array[] = [];

  /** Audio-Backend: bevorzugt injectiertes context.audio, sonst globaler Fallback. */
  protected get audio(): IAudioBackend {
    return this.context?.audio ?? audioEngineBackend;
  }

  public state: PluginState = 'OFF';

  private get syncParamName(): string {
    return `sync.${this.manifest.id}`;
  }

  public isSyncEnabled(): boolean {
    // UI2-P0-003: Die UI-Wahrheit liegt in src/core/session/pluginSync.ts
    // (die SYNC-Taste in der Kopfzeile schreibt dorthin). Der Adapter hat
    // zusätzlich einen eigenen Wert für headless/Tests und für den
    // Serialisierungs-Roundtrip. Ist das Plugin in der UI-Wahrheit geführt,
    // gewinnt sie — sonst wäre die Taste eine Attrappe, die den Audio-Start
    // nie erreicht.
    try {
      if (isSyncPlugin(this.manifest.id)) return isPluginSynced(this.manifest.id);
    } catch { /* pluginSync nicht verfügbar (headless) → eigener Wert */ }
    return this.syncEnabled;
  }

  public setSyncEnabled(enabled: boolean): void {
    this.assertNotDisposed();
    this.syncEnabled = !!enabled;
    this.parameters[this.syncParamName] = this.syncEnabled;
    // Backward compatibility
    this.parameters['sync'] = this.syncEnabled;
  }

  protected constructor(
    public readonly manifest: PluginManifest,
  ) {}

  async initialize(context: PluginRuntimeContext): Promise<void> {
    this.assertNotDisposed();
    this.context = context;
    await this.onInitialize(context);
  }

  protected async onInitialize(
    _context: PluginRuntimeContext,
  ): Promise<void> {
    return undefined;
  }

  setState(next: PluginState): void {
    this.assertNotDisposed();
    this.state = next;
  }

  setParameter(parameter: PluginParameterValue): void {
    this.assertNotDisposed();

    if (
      !this.context ||
      this.context.isLockedByOther(this.manifest.id)
    ) {
      return;
    }

    this.parameters[parameter.name] = parameter.value;
    if (parameter.name === this.syncParamName || parameter.name === 'sync') {
      this.syncEnabled = !!parameter.value;
    }
    this.onParameter(parameter);
  }

  protected onParameter(_parameter: PluginParameterValue): void {
    return undefined;
  }

  process(block: PluginAudioBlock): PluginAudioBlock {
    this.assertNotDisposed();

    if (this.state === 'OFF') {
      // Plugin nicht in der Kette – trocken durchreichen (kein Disconnect-Knall).
      return block;
    }

    // Bypass-Parameter (0 = kein Bypass, 1 = voller Bypass = trocken); Unbrauchbares = 0.
    const bypass = this.parameters['bypass'] === true
      ? 1
      : this.clampValue(this.numberFromParameters('bypass', 0), 0, 1);
    if (bypass === 0) return this.onProcess(block);

    // Trockenes Signal sichern; die Puffer bleiben bei gleicher Blockgröße bestehen.
    const channels = block.channels;
    for (let c = 0; c < channels.length; c++) {
      if (this.dryBuffer[c]?.length !== channels[c].length) this.dryBuffer[c] = new Float32Array(channels[c].length);
      this.dryBuffer[c].set(channels[c]);
    }

    // Auch bei vollem Bypass rechnen, damit Filterzustände beim Zurückblenden stimmen.
    this.onProcess(block);

    // output = bearbeitet*(1-bypass) + trocken*bypass.
    for (let c = 0; c < channels.length; c++) {
      const dry = this.dryBuffer[c];
      const out = channels[c];
      if (bypass === 1) { out.set(dry); continue; }
      for (let i = 0; i < out.length; i++) out[i] = out[i] * (1 - bypass) + dry[i] * bypass;
    }
    return block;
  }

  protected onProcess(block: PluginAudioBlock): PluginAudioBlock {
    return block;
  }

  async handleCommand(command: PluginCommand): Promise<unknown> {
    this.assertNotDisposed();

    if (this.context?.isLockedByOther(this.manifest.id)) {
      throw new Error(`Plugin ${this.manifest.id} is locked by another user`);
    }

    return this.onCommand(command);
  }

  protected async onCommand(
    command: PluginCommand,
  ): Promise<unknown> {
    throw new Error(
      `Unsupported command ${command.name} for ${this.manifest.id}`,
    );
  }

  snapshot(): PluginSnapshot {
    return {
      pluginId: this.manifest.id,
      state: this.state,
      parameters: { ...this.parameters, [this.syncParamName]: this.syncEnabled },
      ...(this.data ? { data: this.data } : {}),
    };
  }

  restore(snapshot: PluginSnapshot): void {
    this.assertNotDisposed();

    if (snapshot?.pluginId !== this.manifest.id) {
      throw new Error(
        `Snapshot mismatch: ${snapshot?.pluginId} != ${this.manifest.id}`,
      );
    }
    const { state, parameters } = snapshot;
    if (!PLUGIN_STATES.includes(state) || !parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
      throw new Error(`Snapshot invalid: ${this.manifest.id}`);
    }

    this.state = state;
    this.parameters = { ...parameters };
    this.data = snapshot.data;
    const syncParam = this.parameters[this.syncParamName] ?? this.parameters['sync'];
    if (typeof syncParam === 'boolean') {
      this.syncEnabled = syncParam;
    } else if (typeof syncParam === 'string') {
      this.syncEnabled = syncParam === 'true';
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }

    this.disposed = true;
    this.cancelPendingSyncStart();
    await this.onDispose();
    this.context = null;
  }

  protected async onDispose(): Promise<void> {
    return undefined;
  }

  protected assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(`Plugin ${this.manifest.id} is already disposed`);
    }
  }

  /** Kleiner, typisierter Helfer: numerischer Parameter mit Clamp. */
  protected numberParam(
    parameter: PluginParameterValue,
    fallback: number,
    min = -Infinity,
    max = Infinity,
  ): number {
    const raw = typeof parameter.value === 'number' ? parameter.value : Number(parameter.value);
    const n = Number.isFinite(raw) ? raw : fallback;
    return Math.min(max, Math.max(min, n));
  }

  /**
   * Zahl aus den **gespeicherten** Parametern (gesetzt über `restore()` oder
   * `setParameter()`), mit Vorgabe. Für die Block-Verarbeitung: `numberParam()`
   * arbeitet auf einem eingehenden Parameter-Objekt, nicht auf dem Zustand.
   */
  protected numberFromParameters(name: string, fallback: number): number {
    const raw = this.parameters[name];
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string') {
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
    return fallback;
  }

  /** Klemmt einen Wert auf [min, max] – für Block-Verarbeitung ohne Allokation. */
  protected clampValue(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
  }

  /**
   * Stereo-Panorama mit konstantem Leistungsanteil (-3 dB in der Mitte):
   * Winkel (pan + 1)·π/4, links cos, rechts sin. In-place, keine Allokation.
   */
  protected constantPowerPan(left: Float32Array, right: Float32Array, pan: number): void {
    const angle = ((pan + 1) * Math.PI) / 4;
    const gLeft = Math.cos(angle);
    const gRight = Math.sin(angle);
    for (let i = 0; i < left.length; i++) {
      left[i] *= gLeft;
      right[i] *= gRight;
    }
  }

  /**
   * Pegel-Steuerung der Sampler-Quellen: Gain (0..2, Vorgabe 1) × Velocity
   * (0..1, Vorgabe 1), in-place, keine Allokation. Faktor 1 = unverändert.
   */
  protected applyGainVelocity(block: PluginAudioBlock): PluginAudioBlock {
    const gain = this.clampValue(this.numberFromParameters('gain', 1), 0, 2);
    const velocity = this.clampValue(this.numberFromParameters('velocity', 1), 0, 1);
    const factor = gain * velocity;
    if (factor === 1) return block;
    for (const channel of block.channels) {
      for (let i = 0; i < channel.length; i++) channel[i] *= factor;
    }
    return block;
  }

  /**
   * Plant einen Start taktgenau auf dem nächsten Main-Takt.
   *
   * Der Callback erhält optional den `SyncTriggerPlan` (startSample + delaySec).
   * Adapter können den Plan an `triggerEvent(..., time)` oder an den
   * Worklet-Pfad (`startSample`) weitergeben.
   *
   * `syncEnabled === false` → sofort (Plan = null).
   * `scheduleAtNextBar` gesetzt → dieses nutzen (echte Audio-Thread-Planung).
   * Sonst → planSyncTrigger + ClockBridge / setTimeout-Fallback.
   */
  protected scheduleSyncStart(
    start: (plan?: SyncTriggerPlan | null) => void,
    scheduleAtNextBar?: (cb: () => void) => void,
  ): void {
    this.cancelPendingSyncStart();

    if (!this.isSyncEnabled()) {
      start(null);
      return;
    }

    if (scheduleAtNextBar) {
      try {
        scheduleAtNextBar(() => start(null));
        return;
      } catch { start(null); return; }
    }

    const clock = clockBridge.getClockState();
    const delayMs = clockBridge.getDelayToQuantizationMs('1bar');
    const sampleRate = clock.sampleRate || 48000;
    const plan: SyncTriggerPlan = {
      targetSixteenth: 0, // filled by nextBarsBoundary inside planSyncTrigger when position is known
      startSample: Math.round((delayMs / 1000) * sampleRate),
      delaySec: delayMs / 1000,
    };

    if (clock.isRunning) {
      const id = clockBridge.scheduleDrop(() => {
        this.scheduledSyncId = undefined;
        start(plan);
      }, '1bar');
      this.scheduledSyncId = id;
    } else {
      const delay = Math.max(0, plan.delaySec * 1000);
      this.syncStartTimeout = setTimeout(() => {
        this.syncStartTimeout = undefined;
        start(plan);
      }, delay);
    }
  }

  /** Bricht evtl. geplante Sync-Starts ab – aufrufer: stop/dispose. */
  protected cancelPendingSyncStart(): void {
    if (this.scheduledSyncId) {
      try { clockBridge.cancelScheduledDrop(this.scheduledSyncId); } catch {}
      this.scheduledSyncId = undefined;
    }
    if (this.syncStartTimeout !== undefined) {
      try { clearTimeout(this.syncStartTimeout); } catch {}
      this.syncStartTimeout = undefined;
    }
  }
}
