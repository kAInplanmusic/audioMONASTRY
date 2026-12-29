/**
 * audioMONASTRY · AI Orchestrator – Gemeinsame Typen
 * ===================================================
 * Zentrale Typen für Job-System, Session-Lifecycle, Model Registry/Manager,
 * MCP-Runtime, Cost-Tracking und Provider-Routing.
 */

/** AI-Task-Klassen (Provider-Routing). */
export type AiTask =
  | 'llm'
  | 'gui.execute'
  | 'audio.master'
  | 'audio.upsample'
  | 'tts'
  | 'sing'
  | 'song'
  | 'stem.separate'
  | 'audio.classify'
  | 'audio.transcribe'
  | 'audio.embed'
  | 'audio.analyze'
  | 'audio.diarize'
  | 'audio.understand'
  | 'audio.generate'
  | 'multimodal'
  | 'nlu'
  // 8-Instanzen-Architektur: Visuals + Agent bekommen eigene Task-Klassen,
  // damit das Routing pro Rolle eindeutig bleibt (disjunkte Task-Mengen).
  | 'image.generate'
  | 'video.generate'
  | 'video.abstract'
  | 'agent.orchestrate'
  // Intern: Warmup-Task für Flotten-Management
  | 'warmup';

/**
 * Provider-IDs des Orchestrators.
 *
 * Vast AI ist der einzige GPU-Provider. `vast-*` sind die acht Rollen der
 * GPU-Flotte (siehe endpointRegistry.ts) – je mit eigener Endpoint-ID,
 * eigenem VRAM-Budget und disjunkter Task-Menge.
 *
 * `local` ist der lokale Provider für Entwicklungs- und Testzwecke.
 * `pseudoGpu` ist die PseudogpuInstanz - CPU-Fallback-Architektur, die
 * an die KI-Schnittstellen der App "dockt" und grundlegende Funktionen
 * steuert anstatt KI-Inferenz durchzuführen.
 */
export type AiProviderId =
  | 'vast'
  | 'vast-brain'
  | 'vast-ears'
  | 'vast-voiceGen'
  | 'vast-music'
  | 'vast-imageHq'
  | 'vast-videoReal'
  | 'vast-videoAbstract'
  | 'vast-orchestrator'
  | 'pseudoGpu'
  | 'local'
  | LlmProviderId;

/** LLM-Provider des LlmRouter (Teilmenge von AiProviderId). */
export type LlmProviderId = 'vast-local' | 'deepseek-flash' | 'deepseek-pro';

/** Modell-Ladeklassen (Multi-Model Loading). */
export type ModelLoadClass = 'CORE' | 'FREQUENT' | 'ON_DEMAND' | 'RARE';

/** Job-Status. */
export type JobStatus =
  | 'QUEUED'
  | 'STARTING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'TIMEOUT';

/** Session-Zustände (Lifecycle). */
export type SessionState =
  | 'CREATED'
  | 'STARTING'
  | 'WAKING_GPU'
  | 'LOADING_MODELS'
  | 'READY'
  | 'ACTIVE'
  | 'IDLE'
  | 'SHUTTING_DOWN'
  | 'CLOSED'
  | 'ERROR';

/** MCP-Permissions (Stufe 1..4). */
export type McpPermission = 'READ' | 'WRITE' | 'EXECUTION' | 'DESTRUCTIVE';

export const MCP_PERMISSION_LEVEL: Record<McpPermission, number> = {
  READ: 1,
  WRITE: 2,
  EXECUTION: 3,
  DESTRUCTIVE: 4,
};

/** ModelDefinition (Spiegel von model_manifest.json – Revision-Pinning). */
export interface ModelDefinition {
  id: string;
  repository: string;
  /** Fester Commit/Tag – niemals `latest` in Production. */
  revision: string;
  task: AiTask;
  framework: string;
  estimatedVRAM: number;
  cpuOnly?: boolean;
  componentOnly?: boolean;
  estimatedRAM: number;
  loadPriority: number;
  preload: boolean;
  loadClass: ModelLoadClass;
  quantization: string;
  dependencies: string[];
  inputFormats: string[];
  outputFormats: string[];
  maxDuration: number;
  concurrency: number;
  timeout: number;
  license: string;
}

/** Ein AI-Job. */
export interface AiJob {
  jobId: string;
  sessionId: string;
  userId: string;
  task: AiTask;
  model: string;
  provider: AiProviderId;
  status: JobStatus;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
  durationMs: number | null;
  error: string | null;
  dedupeKey: string | null;
  /**
   * Vom Aufrufer mitgegebener Idempotenz-Schlüssel (z. B. HTTP `Idempotency-Key`).
   * Gleicher Schlüssel + gleicher Payload ⇒ derselbe Job (auch nach Abschluss),
   * gleicher Schlüssel + anderer Payload ⇒ Konflikt.
   */
  idempotencyKey?: string | null;
  result?: unknown;
}

/** Eine AI-Session. */
export interface AiSession {
  sessionId: string;
  state: SessionState;
  createdAt: number;
  lastActivity: number;
  activeJobs: number;
  loadedModels: string[];
  endpointState: 'inactive' | 'waking' | 'ready' | 'error';
}

/** Provider-Interface: austauschbare AI-Provider. */
export interface IAiProvider {
  readonly id: AiProviderId;
  /** Ist der Provider aktuell verfügbar (Keys/Endpoint konfiguriert)? */
  readonly available: boolean;
  /**
   * Verfügbarkeit für genau diesen Auftrag. Eine GPU-Rolle bedient mehrere Pods; es zählt der
   * Pod, der den Auftrag ausführt, nicht der Standard-Pod der Rolle. Fehlt = `available`.
   */
  availableFor?(task: AiTask, model?: string, input?: unknown): boolean;
  /** Ausfallbereich für den Schutzschalter (Standard: `id`). */
  failureScope?(task: AiTask, model?: string, input?: unknown): string;
  /** Kann dieser Provider den Task mit dem Modell ausführen? */
  canRun(task: AiTask, model?: string): boolean;
  /** Schätzung der Kosten (USD) für einen Task. */
  estimateCostUsd(task: AiTask, model?: string): number;
  /** Führt den Task aus. Wirft AiProviderError bei Provider-Fehlern. */
  run(task: AiTask, model: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
}

/** Normalisierter Provider-Fehler. */
export class AiProviderError extends Error {
  constructor(
    public readonly provider: AiProviderId,
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'AiProviderError';
  }
}

/** Abbruch, Schalter oder ungültige Eingabe: der Pod ist gesund, der Fehler zählt nicht für den Schutzschalter. */
const CALLER_FAULT_CODES: ReadonlySet<string> = new Set([
  'CANCELLED', 'AI_DISABLED', 'AI_VISUALS_OFF', 'ROLE_ROUTE_OFF', 'ROLE_ROUTE_SIM', 'POD_WAKE_AI_OFF', 'POD_WAKE_SIMULATION',
  'INPUT_TOO_LONG', 'INVALID_INPUT', 'INVALID_PAYLOAD', 'INVALID_TASK', 'INVALID_MODEL',
]);

/** Mit `signal`: lief darüber ein Zeitlimit ab, hat der Pod zu lange gebraucht – das zählt als Ausfall. */
export function isCallerFault(error: unknown, signal?: AbortSignal): boolean {
  if (!(error instanceof AiProviderError) || !CALLER_FAULT_CODES.has(error.code)) return false;
  const reason: unknown = signal?.aborted ? signal.reason : undefined;
  return !(error.code === 'CANCELLED' && (reason === 'timeout' || (reason as Error | undefined)?.name === 'TimeoutError'));
}
