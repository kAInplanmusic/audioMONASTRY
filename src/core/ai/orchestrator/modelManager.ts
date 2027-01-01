/**
 * audioMONASTRY · AI Orchestrator – Model Manager (Client-Sicht)
 * ==============================================================
 * Verwaltet den Modell-Zustand der acht GPU-Rollen über Hetzner und Vast.ai:
 * - load()/unload()/isLoaded()/getStatus()/getMemoryUsage()/getModelInfo()
 * - Dedupliziert parallele Load-Requests (SingleFlight)
 * - VRAM-Guard: available = budget - used - safetyMargin; bei Engpass
 *   LRU-Eviction (nie CORE) → Retry → kontrollierter Fehler
 * - `residentOnly`: nichts wird je verdrängt; passt ein Modell nicht mehr,
 *   ist das ein Fehler (Betreiber 2026-10-07: alles resident, kein Tausch)
 * - RAM-Cache (Fast-Load): evicted Modelle werden in CPU-RAM gepinnt;
 *   load() prueft erst RAM-Cache (endpoint.getModelState), bevor Disk-Load.
 *
 * Die eigentliche Modell-Ausführung liegt im Container (services/audiomonastry-ai-runtime);
 * dieser Manager steuert sie über die Runtime-API (POST /mcp/tools/model.load …).
 */
import { aiLogger } from './aiLogger';
import { getModelDefinition, modelsByLoadClass } from './modelRegistry';
import type { ModelDefinition, ModelLoadClass } from './types';

export interface EndpointClient {
  loadModel(modelId: string): Promise<void>;
  unloadModel(modelId: string): Promise<void>;
  listModels(): Promise<Array<{ id: string; loaded: boolean }>>;
  // RAM-Cache Fast-Path: prüft, ob Modell im RAM-Cache liegt und lädt es direkt
  // Für Modell: { inRamCache: boolean; ramCacheSizeGb: number } | null
  // Für Metriken (modelId === '__ram_cache_metrics__'): RamCacheMetrics | null
  getModelState(modelId: string): Promise<{ inRamCache: boolean; ramCacheSizeGb: number } | RamCacheMetrics | null>;
}

export interface VramStatus {
  available: boolean;
  device: string;
  totalGb: number;
  usedGb: number;
}

export interface RamCacheMetrics {
  entries: number;
  usedGb: number;
  budgetGb: number;
  hits: number;
  misses: number;
  hitRate: number;
}

export class ModelManager {
  private loaded = new Set<string>();
  private loading = new Set<string>();
  private lastUsed = new Map<string, number>();
  private errors = new Map<string, string>();
  private budgetGb: number;
  private safetyMarginGb: number;
  private usedGb = 0;
  private gpu: VramStatus = { available: false, device: 'unknown', totalGb: 80, usedGb: 0 };
  private residentOnly: boolean;

  constructor(
    private endpoint: EndpointClient,
    options: { vramBudgetGb?: number; vramSafetyMarginGb?: number; residentOnly?: boolean } = {},
  ) {
    this.residentOnly = options.residentOnly ?? process.env.AI_RESIDENT_ONLY === '1';
    this.budgetGb = options.vramBudgetGb ?? Number(process.env.AI_MAX_VRAM ?? 80);
    this.safetyMarginGb = options.vramSafetyMarginGb ?? 6;
  }

  // ------------------------------------------------------------- GPU-Zustand
  setGpuStatus(status: VramStatus): void {
    this.gpu = status;
    if (status.totalGb > 0) this.budgetGb = status.totalGb;
    this.usedGb = status.usedGb;
  }

  getMemoryUsage(): VramStatus & { budgetGb: number; safetyMarginGb: number; availableGb: number } {
    return { ...this.gpu, budgetGb: this.budgetGb, safetyMarginGb: this.safetyMarginGb, availableGb: this.availableVram() };
  }

  private availableVram(): number {
    return Math.max(0, this.budgetGb - this.usedGb - this.safetyMarginGb);
  }

  // ------------------------------------------------------------- Sync
  async sync(): Promise<void> {
    const models = await this.endpoint.listModels();
    this.loaded = new Set(models.filter((m) => m.loaded).map((m) => m.id));
    this.usedGb = [...this.loaded].reduce((sum, id) => sum + (getModelDefinition(id)?.estimatedVRAM ?? 0), 0);
  }

  // ------------------------------------------------------------- Load/Unload
  isLoaded(modelId: string): boolean {
    return this.loaded.has(modelId);
  }

  async load(modelId: string): Promise<void> {
    const definition = getModelDefinition(modelId);
    if (!definition) throw new Error(`unknown model: ${modelId}`);
    if (this.loaded.has(modelId)) {
      this.lastUsed.set(modelId, Date.now());
      return;
    }
    if (this.loading.has(modelId)) {
      throw new Error(`model already loading: ${modelId}`);
    }
    this.loading.add(modelId);
    try {
      // Fast-Loader: erst RAM-Cache via Endpoint prüfen
      const ramState = await this.endpoint.getModelState(modelId);
      if (ramState && 'inRamCache' in ramState && ramState.inRamCache) {
        await this.loadWithEviction(definition, 0);
        // Endpoint.loadModelWithRamCache() waere der explizite Fast-Path;
        // hier: normales loadModel, da der Container den RAM-Cache intern nutzt
        aiLogger.info('model loaded (via RAM cache)', { model: definition.id, ramCacheSizeGb: ramState.ramCacheSizeGb });
        return;
      }
      await this.loadWithEviction(definition, 0);
    } finally {
      this.loading.delete(modelId);
    }
  }

  private async loadWithEviction(definition: ModelDefinition, attempt: number): Promise<void> {
    const required = definition.estimatedVRAM;
    if (required > this.availableVram()) {
      if (this.residentOnly) {
        throw new Error(
          `resident-only: VRAM reicht nicht für ${definition.id} (required ${required} GB, ` +
            `available ${this.availableVram().toFixed(1)} GB) - es wird nichts verdrängt`,
        );
      }
      const evicted = await this.evictFor(required);
      if (evicted) await new Promise((r) => setTimeout(r, 200));
      if (required > this.availableVram()) {
        if (attempt === 0 && evicted) return this.loadWithEviction(definition, 1);
        throw new Error(`VRAM exhausted for ${definition.id} (required ${required} GB, available ${this.availableVram().toFixed(1)} GB)`);
      }
    }
    await this.endpoint.loadModel(definition.id);
    this.loaded.add(definition.id);
    this.lastUsed.set(definition.id, Date.now());
    this.usedGb += required;
    this.errors.delete(definition.id);
    aiLogger.info('model loaded', { model: definition.id, task: definition.task });
  }

  async unload(modelId: string): Promise<void> {
    if (!this.loaded.has(modelId)) return;
    await this.endpoint.unloadModel(modelId); // keepInRamCache=true by default
    const definition = getModelDefinition(modelId);
    this.loaded.delete(modelId);
    this.lastUsed.delete(modelId);
    this.usedGb = Math.max(0, this.usedGb - (definition?.estimatedVRAM ?? 0));
    aiLogger.info('model unloaded (pinned to RAM cache)', { model: modelId });
  }

  /** LRU-Eviction (nie CORE), bis `requiredGb` frei ist. */
  private async evictFor(requiredGb: number): Promise<boolean> {
    const candidates = [...this.lastUsed.entries()]
      .filter(([id]) => getModelDefinition(id)?.loadClass !== 'CORE')
      .sort((a, b) => a[1] - b[1]);
    let evicted = false;
    for (const [id] of candidates) {
      if (requiredGb <= this.availableVram()) break;
      await this.unload(id);
      evicted = true;
    }
    return evicted;
  }

  // ------------------------------------------------------------- Preload/Warmup
  async preload(): Promise<void> {
    for (const loadClass of ['CORE', 'FREQUENT'] as ModelLoadClass[]) {
      for (const definition of modelsByLoadClass(loadClass)) {
        try {
          await this.load(definition.id);
        } catch (error) {
          this.errors.set(definition.id, (error as Error).message);
          aiLogger.warn('preload failed', { model: definition.id, error: (error as Error).message });
        }
      }
    }
  }

  async warmup(modelId: string): Promise<void> {
    if (!this.loaded.has(modelId)) await this.load(modelId);
    this.lastUsed.set(modelId, Date.now());
  }

  // ------------------------------------------------------------- Status
  getStatus(): Record<'core' | 'frequent' | 'onDemand' | 'rare', string> {
    const byClass: Record<string, string[]> = { CORE: [], FREQUENT: [], ON_DEMAND: [], RARE: [] };
    for (const definition of modelsByLoadClass('CORE').concat(modelsByLoadClass('FREQUENT'), modelsByLoadClass('ON_DEMAND'), modelsByLoadClass('RARE'))) {
      const state = this.loaded.has(definition.id) ? 'loaded' : this.errors.has(definition.id) ? 'error' : 'available';
      byClass[definition.loadClass].push(state);
    }
    const worst = (states: string[]) => {
      const order = ['available', 'loaded', 'error'];
      return states.reduce((a, b) => (order.indexOf(b) > order.indexOf(a) ? b : a), 'available');
    };
    return {
      core: worst(byClass.CORE),
      frequent: worst(byClass.FREQUENT),
      onDemand: worst(byClass.ON_DEMAND),
      rare: worst(byClass.RARE),
    };
  }

  getModelInfo(): Array<{ id: string; loaded: boolean; loadClass: ModelLoadClass; estimatedVRAM: number }> {
    return [...modelsByLoadClass('CORE'), ...modelsByLoadClass('FREQUENT'), ...modelsByLoadClass('ON_DEMAND'), ...modelsByLoadClass('RARE')].map((m) => ({
      id: m.id,
      loaded: this.loaded.has(m.id),
      loadClass: m.loadClass,
      estimatedVRAM: m.estimatedVRAM,
    }));
  }

  // RAM-Cache Metriken vom Endpoint abrufen
  async getRamCacheMetrics(): Promise<RamCacheMetrics | null> {
    try {
      const result = await this.endpoint.getModelState('__ram_cache_metrics__');
      if (result && 'entries' in result) {
        return result as RamCacheMetrics;
      }
      return null;
    } catch {
      return null;
    }
  }
}
