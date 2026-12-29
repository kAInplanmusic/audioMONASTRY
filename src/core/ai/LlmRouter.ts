/**
 * audioMONASTRY · App-weiter AI Control Layer (LLM-Router)
 * ========================================================
 * Betreiber-Vorgabe 2026-10-07 (RT-AUDIT-P1-014, docs/audit/AUDIT_2026-10-07_AI_LOKAL.md):
 * Die Produkt-AI läuft LOKAL auf der eigenen GPU-Flotte (Vast AI (Rolle `brain`),
 * Qwen quantisiert). Cloud-Anbieter waren nur Entwicklungswerkzeuge und sind
 * aus dem Code entfernt (Cerebras, OpenRouter, Mistral, PublicAI, Gemini, OpenAI).
 *
 * Einzige zulässige externe Ausnahme: DeepSeek V4 als Notfall-Backup bzw.
 * „zweites Augenpaar“ – und auch das nur, wenn der Betreiber es per Positivliste
 * freischaltet:
 *
 *   AI_EXTERNAL_LLM_ALLOWLIST=deepseek-pro            (nur Pro)
 *   AI_EXTERNAL_LLM_ALLOWLIST=deepseek-pro,deepseek-flash
 *
 * Ohne Positivliste verlässt kein LLM-Aufruf das eigene System. Das alte
 * `AI_ALLOW_EXTERNAL_LLM=true` wirkt nur noch als Alias für beide DeepSeek-Wege
 * und wird beim Start als veraltet gemeldet.
 *
 * Hinweis: `deepseek-chat`/`deepseek-reasoner` sind seit 2026-07-24 deprecated;
 * wir nutzen `deepseek-v4-flash`/`deepseek-v4-pro` mit `reasoning_effort`.
 */
import { VastProvider } from './orchestrator/vastProvider';
import { PLUGIN_COMMAND_CATALOG } from '../../utils/prompts';
import { aiQualityTier, isAiDisabled, isPseudoGpuFallback, isRoleAllowed } from './aiGate';
import { SIMULATION_MODEL, SimulationQuestionError, simulationEngine } from './simulation/simulationEngine';
import { publicReason } from './upstreamErrors';
import { aiLogger } from './orchestrator/aiLogger';
import { CircuitBreaker, type BreakerState } from './orchestrator/circuitBreaker';
import { CostTracker } from './orchestrator/costTracker';
import { fleetMode, podToken } from './orchestrator/podRouting';
import { usesVast } from './orchestrator/gpuControl';
import { AiProviderError, isCallerFault, type LlmProviderId } from './orchestrator/types';
export type { LlmProviderId } from './orchestrator/types';

export type LlmComplexity = 'simple' | 'moderate' | 'complex';

/** Externe Provider, die überhaupt freigeschaltet werden DÜRFEN (Betreiber-Vorgabe). */
const EXTERNAL_LLM_PROVIDERS = ['deepseek-pro', 'deepseek-flash'] as const;
export type ExternalLlmProviderId = (typeof EXTERNAL_LLM_PROVIDERS)[number];

export interface LlmCompletion {
  /** `simulation`: auf der eigenen CPU verstanden (Vast aus), kein Sprachmodell-Aufruf. */
  provider: LlmProviderId | 'simulation';
  text: string;
  latencyMs: number;
  /**
   * INFRA-AI-004: der TATSAECHLICH angefragte Modellname (nicht der Provider).
   * Vorher landete im Kostenbuch/Eval-Record nur die Provider-ID.
   */
  model?: string;
  /**
   * RT-AUDIT-P1-015: Zeit bis zum ersten Token (nur Streaming-Aufrufe über
   * `LlmRouter.completeStream`). Grundlage der TTFT-Messung in benchmark-brain.
   */
  ttftMs?: number;
}

export interface LlmRequest {
  /** Explicit typed DAW path; general text completion keeps the Brain model. */
  execution?: 'daw-commands';
  /**
   * Reiner Auftragstext ohne Prompt-Rahmen. Nur damit kann die KI-Simulation (Vast aus) einen Befehl
   * verstehen; ohne ihn bleibt sie außen vor.
   */
  task?: string;
  prompt: string;
  complexity: LlmComplexity;
  maxTokens?: number;
  temperature?: number;
  /** DeepSeek-V4: 'low' | 'high' | 'max' (Default: low, spart Tokens). */
  reasoningEffort?: 'low' | 'high' | 'max';
  /**
   * INFRA-AI-004: Zeitlimit mit ECHTEM Abbruch. Ohne Angabe gilt
   * `LLM_TIMEOUT_MS` (Default 60 000). Ein hängender Provider blockiert die
   * Fallback-Kette damit nicht mehr endlos.
   */
  timeoutMs?: number;
  /** Zusätzliches Abbruchsignal des Aufrufers (z. B. Job-Abbruch im UI). */
  signal?: AbortSignal;
  /** Streaming aktivieren (nur bei vLLM/OpenAI-kompatiblen Providern). */
  stream?: boolean;
  /** Callback für jeden Token-Chunk (nur bei stream=true). */
  onToken?: (token: string) => void;
  /**
   * RT-AUDIT-P1-015: JSON-Schema für Guided Decoding (DAW-Executor). Der
   * vLLM-Brain-Endpoint erzwingt es per `guided_json`; andere Provider
   * ignorieren es (die Validierung im Executor bleibt die letzte Instanz).
   */
  jsonSchema?: Record<string, unknown>;
}

/** Wirksames Zeitlimit eines LLM-Aufrufs (env `LLM_TIMEOUT_MS`, Default 60 000). */
export function llmTimeoutMs(): number {
  const raw = Number(envKey('LLM_TIMEOUT_MS') ?? 60_000);
  return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
}

/** Fehler eines abgebrochenen LLM-Aufrufs (Timeout oder Aufrufer-Abbruch). */
export class LlmTimeoutError extends Error {
  readonly code = 'LLM_TIMEOUT';
  constructor(ms: number) {
    super(`LLM-Aufruf nach ${ms} ms abgebrochen (LLM_TIMEOUT_MS)`);
    this.name = 'LlmTimeoutError';
  }
}

function noProviderError(): Error {
  if (isAiDisabled()) return new AiProviderError('local', 'AI_DISABLED', 'Kein LLM-Provider verfügbar: KI ist ausgeschaltet.', false);
  return new Error('Kein LLM-Provider verfügbar (KI-Server nicht erreichbar).');
}

/**
 * Verbindet Aufrufer-Signal und Zeitlimit zu einem Signal. `AbortSignal.any`
 * ist Node 20+/moderne Browser; fehlt es, gewinnt das Zeitlimit.
 */
function combineSignals(timeoutMs: number, signal?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)));
  if (!signal) return { signal: timeoutSignal, dispose: () => {} };
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === 'function') return { signal: anyFn([timeoutSignal, signal]), dispose: () => {} };
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  timeoutSignal.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => signal.removeEventListener('abort', abort),
  };
}

export interface ILlmProvider {
  readonly id: LlmProviderId;
  readonly available: boolean;
  /** Verfügbarkeit für genau diese Anfrage (Executor und Brain sind getrennte Pods). Fehlt = `available`. */
  availableFor?(req: LlmRequest): boolean;
  /** Ausfallbereich für den Schutzschalter (Standard: `id`). */
  failureScope?(req: LlmRequest): string;
  complete(req: LlmRequest): Promise<LlmCompletion>;
  /** Streaming-Version (optional; nur bei vLLM/OpenAI-kompatiblen Providern). */
  completeStream?(req: LlmRequest): AsyncIterable<string>;
  /** Kann der Provider in der aktuellen Konfiguration streamen? (Default: ja, wenn completeStream existiert) */
  canStream?(): boolean;
  /** Modellname, den ein Streaming-Aufruf verwenden würde (Diagnose/Kostenbuch). */
  streamModel?(req: LlmRequest): string;
}

/**
 * RT-AUDIT-P1-015: Liest einen OpenAI-kompatiblen SSE-Strom (`data: {…}` je
 * Zeile, Ende mit `data: [DONE]`) und liefert die Text-Deltas. Gemeinsam für
 * DeepSeek und den vLLM-Brain – vorher stand die Logik nur im DeepSeek-Weg.
 */
export async function* readOpenAiSse(resp: Response): AsyncIterable<string> {
  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`HTTP ${resp.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  }
  const reader = resp.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try {
        const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
        const delta = parsed.choices?.[0]?.delta?.content;
        if (delta) yield delta;
      } catch {
        // unvollständige/fremde Zeile ignorieren
      }
    }
  }
}

/**
 * AI-P1-008: Der OpenAI-kompatible Brain-Endpoint (worker-vllm) adressiert sein
 * Modell ueber den HUGGINGFACE-Namen, den der Endpoint tatsaechlich serviert -
 * NICHT ueber den internen Kurznamen.
 *
 * Live belegt (2026-09-18) im Worker-Log des Endpoints ppxo7wrn599p0q:
 *   `The model `qwen3-14b` does not exist.` (NotFoundError, HTTP 404)
 * Der Endpoint bietet `Qwen/Qwen3-14B-AWQ` an (`GET /openai/v1/models`). Folge:
 * jeder LLM-Aufruf scheiterte, und aufrufende Features fielen STILL auf lokale
 * Ersatzpfade zurueck (z.B. der Drop-Generator auf seinen lokalen Generator).
 */
const OPENAI_COMPAT_BRAIN_MODEL_DEFAULT = 'Qwen/Qwen3-14B-AWQ';

/** Modellname fuer den OpenAI-kompatiblen Weg (per Env ueberschreibbar). */
function openAiCompatBrainModel(): string {
  if (usesVast()) return 'Qwen/Qwen3.8-27B-FP8';
  return envKey('VAST_BRAIN_OPENAI_MODEL') || envKey('VAST_BRAIN_OPENAI_MODEL') || (fleetMode() === 'pods' ? 'Qwen/Qwen3.8-27B-FP8' : OPENAI_COMPAT_BRAIN_MODEL_DEFAULT);
}

/**
 * INFRA-RUNPOD-003: Die Brain-Modell-Identifier, auf die der Router ohne
 * gesetzte Overrides zurückfällt.
 *
 * Diese Werte sind die Kante zum Rollen-Manifest: wer hier einen Namen ändert,
 * muss ihn dort anlegen (repository + gepinnte Revision), sonst scheitert der
 * native Pfad mit `ModelUnavailableError: unknown model`. `tests/aiModelIdentity.test.ts`
 * prüft das gegen `services/audiomonastry-ai-runtime/model_manifest.json`.
 */
export function brainModelDefaults(): { executor: string; standard: string; openAiCompat: string } {
  if (usesVast()) return { executor: 'qwen3-4b', standard: 'qwen38-27b-fp8', openAiCompat: openAiCompatBrainModel() };
  return {
    executor: envKey('VAST_EXECUTOR_MODEL') || 'qwen3-4b',
    standard: envKey('VAST_BRAIN_MODEL') || (fleetMode() === 'pods' ? 'qwen38-27b-fp8' : DEFAULT_MODELS['vast-local']),
    openAiCompat: openAiCompatBrainModel(),
  };
}

const DEFAULT_MODELS: Record<LlmProviderId, string> = {
  // Gepinntes, heute lauffähiges Brain-Modell fuer den NATIVEN Worker-Weg
  // (task 'llm'): dort gelten die internen Kurznamen. Upgrade (z. B. das
  // geplante quantisierte Qwen 3.8, RT-AUDIT-P1-015) per VAST_BRAIN_MODEL,
  // sobald Manifest-Eintrag + Revision gepinnt sind.
  'vast-local': 'qwen3-14b',
  'deepseek-flash': 'deepseek-v4-flash',
  'deepseek-pro': 'deepseek-v4-pro',
};

/**
 * Provider, die ohne externen Netzzugriff auskommen (lokal gehostet).
 * Seit „AI nur lokal“ sind das die einzigen, die per Default erlaubt sind.
 */
const LOCAL_LLM_PROVIDERS: ReadonlySet<LlmProviderId> = new Set<LlmProviderId>(['vast-local']);

let legacyAllowWarned = false;
let unknownAllowWarned = '';

/**
 * RT-AUDIT-P1-014: Positivliste der freigeschalteten EXTERNEN Provider.
 *
 * Quelle: `AI_EXTERNAL_LLM_ALLOWLIST` (Komma-Liste). Zulässig sind nur IDs aus
 * `EXTERNAL_LLM_PROVIDERS`; alles andere wird ignoriert und einmal gewarnt.
 * Rückwärtskompatibel: `AI_ALLOW_EXTERNAL_LLM=true` (alter Alles-oder-nichts-
 * Schalter) gilt als Freigabe beider DeepSeek-Wege und wird als veraltet gemeldet.
 */
export function externalLlmAllowlist(): ReadonlySet<ExternalLlmProviderId> {
  const allowed = new Set<ExternalLlmProviderId>();
  const raw = envKey('AI_EXTERNAL_LLM_ALLOWLIST') ?? '';
  const unknown: string[] = [];
  for (const part of raw.split(',')) {
    const id = part.trim().toLowerCase();
    if (!id) continue;
    if ((EXTERNAL_LLM_PROVIDERS as readonly string[]).includes(id)) allowed.add(id as ExternalLlmProviderId);
    else unknown.push(id);
  }
  if (unknown.length > 0 && unknownAllowWarned !== unknown.join(',')) {
    unknownAllowWarned = unknown.join(',');
    aiLogger.warn('AI_EXTERNAL_LLM_ALLOWLIST: unbekannte/nicht zulaessige Provider ignoriert', { ignored: unknown, allowedValues: [...EXTERNAL_LLM_PROVIDERS] });
  }
  if (envKey('AI_ALLOW_EXTERNAL_LLM') === 'true') {
    if (!legacyAllowWarned) {
      legacyAllowWarned = true;
      aiLogger.warn('AI_ALLOW_EXTERNAL_LLM ist veraltet – bitte AI_EXTERNAL_LLM_ALLOWLIST=deepseek-pro[,deepseek-flash] setzen', {});
    }
    for (const id of EXTERNAL_LLM_PROVIDERS) allowed.add(id);
  }
  return allowed;
}

/**
 * INFRA-AI-004: Kostenbuch aller `LlmRouter`-Aufrufe.
 *
 * Der Orchestrator führt sein eigenes Buch für Jobs; LLM-Aufrufe direkt über den
 * Router (Sprachbefehle, Eval, Drop-Generator) liefen bisher an JEDER Erfassung
 * vorbei. Eigene Instanz, damit sich beide Bücher nicht gegenseitig verkürzen
 * (CostTracker prunt nach 30 Tagen), und exportiert für Status/Diagnose.
 */
export const llmCostTracker = new CostTracker();

/**
 * INFRA-AI-005: Qualitätsstufe der Einstellung in der Provider-Kette.
 *
 * Bei `high` (aiMONK = PRO) wandert das stärkere Modell nach vorn – vor den
 * schnellen Weg. Die Reihenfolge ändert sich nur, wenn der Provider überhaupt
 * registriert/zugelassen ist (Positivliste `AI_EXTERNAL_LLM_ALLOWLIST`), sonst bleibt die Kette
 * unverändert.
 */
function promoteQuality(order: LlmProviderId[]): LlmProviderId[] {
  if (!order.includes('deepseek-pro')) return order;
  const rest = order.filter((id) => id !== 'deepseek-pro');
  // Lokaler Provider bleibt vorn (`vast-local`); das stärkere Modell
  // schiebt sich direkt DAHINTER, vor den schnellen DeepSeek-Weg.
  const anchor = rest.indexOf('vast-local');
  const at = anchor >= 0 ? anchor + 1 : 0;
  return [...rest.slice(0, at), 'deepseek-pro', ...rest.slice(at)];
}

function envKey(name: string): string | undefined {
  const v = (typeof process !== 'undefined' && process.env ? process.env[name] : undefined)?.trim();
  return v && v.length > 0 ? v : undefined;
}

function postJson(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

async function extractText(resp: Response): Promise<string> {
  if (!resp.ok) {
    // AI-P1-008: Den Fehlerkoerper mitnehmen. Ohne ihn blieb nur "HTTP 500"
    // uebrig, obwohl der Endpoint den Grund nennt ("The model `x` does not exist.")
    // - genau daran hing die Diagnose eines kaputten LLM-Wegs.
    const detail = await resp.text().catch(() => '');
    throw new Error(`HTTP ${resp.status}${detail ? `: ${detail.slice(0, 300)}` : ''}`);
  }
  const data = await resp.json();
  const anyData = data as Record<string, unknown>;
  if (typeof anyData?.text === 'string') return anyData.text;
  if (Array.isArray(anyData?.choices) && anyData.choices.length > 0) {
    const first = anyData.choices[0] as Record<string, unknown>;
    const message = first?.message as Record<string, unknown> | undefined;
    if (typeof message?.content === 'string' && message.content.length > 0) return message.content;
    // DeepSeek-Reasoning: content kann leer sein, wenn das Reasoning-Budget
    // die Tokens verbraucht hat -> dann reasoning_content verwenden.
    if (typeof message?.reasoning_content === 'string' && message.reasoning_content.length > 0) {
      return message.reasoning_content;
    }
  }
  if (Array.isArray(anyData?.candidates) && anyData.candidates.length > 0) {
    const first = anyData.candidates[0] as Record<string, unknown>;
    const content = first?.content as { parts?: { text?: string }[] } | undefined;
    const text = content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (text) return text;
  }
  if (typeof anyData?.response === 'string') return anyData.response;
  return JSON.stringify(data);
}

/** OpenAI-kompatibler Chat-Provider (DeepSeek V4 – einziger zulässiger externer Weg). */
class OpenAiCompatibleProvider implements ILlmProvider {
  constructor(
    public readonly id: LlmProviderId,
    private baseUrl: string,
    private envName: string,
    private model?: string,
    private modelEnvName?: string,
  ) {}

  get available(): boolean {
    return Boolean(envKey(this.envName));
  }

  async complete(req: LlmRequest): Promise<LlmCompletion> {
      const started = Date.now();
      const model = this.model?.trim() || envKey(this.modelEnvName ?? `${this.envName}_MODEL`) || DEFAULT_MODELS[this.id];
      const body: Record<string, unknown> = {
        model,
        messages: [{ role: 'user', content: req.prompt }],
        max_tokens: req.maxTokens ?? (this.id.startsWith('deepseek') ? 1024 : 512),
        temperature: req.temperature ?? 0.7,
      };
      if (this.id === 'deepseek-flash' || this.id === 'deepseek-pro') {
        body.reasoning_effort = req.reasoningEffort ?? 'low';
      }
      const resp = await postJson(this.baseUrl, { Authorization: `Bearer ${envKey(this.envName)}` }, body, req.signal);
      return { provider: this.id, text: await extractText(resp), latencyMs: Date.now() - started, model };
    }

    /** Streaming-Complete (vLLM/OpenAI-kompatibel). */
    async *completeStream(req: LlmRequest): AsyncIterable<string> {
      const model = this.model?.trim() || envKey(this.modelEnvName ?? `${this.envName}_MODEL`) || DEFAULT_MODELS[this.id];
      const body: Record<string, unknown> = {
        model,
        messages: [{ role: 'user', content: req.prompt }],
        max_tokens: req.maxTokens ?? (this.id.startsWith('deepseek') ? 1024 : 512),
        temperature: req.temperature ?? 0.7,
        stream: true,
      };
      if (this.id === 'deepseek-flash' || this.id === 'deepseek-pro') {
        body.reasoning_effort = req.reasoningEffort ?? 'low';
      }
      const resp = await postJson(this.baseUrl, { Authorization: `Bearer ${envKey(this.envName)}` }, body, req.signal);
      yield* readOpenAiSse(resp);
    }

    streamModel(): string {
      return this.model?.trim() || envKey(this.modelEnvName ?? `${this.envName}_MODEL`) || DEFAULT_MODELS[this.id];
    }
  }

/**
 * Lokales Brain der GPU-Flotte (Rolle `brain`).
 *
 * Vast AI ist der einzige GPU-Provider (RunPod vollständig entfernt seit 2026-11).
 * Zwei Betriebsarten pro Provider:
 *
 * 1. **Nativ (Default):** Der Aufruf geht über den entsprechenden Provider
 *    an den Rollen-Endpoint – `POST /run` + Status-Polling mit `task: "llm"`.
 * 2. **OpenAI-kompatibel (optional):** Ist `VAST_BRAIN_OPENAI_URL` gesetzt,
 *    wird stattdessen `<url>/chat/completions` aufgerufen. Das ist schneller,
 *    braucht aber ein Image mit `AI_INSTALL_VLLM=1` (vLLM im Worker).
 *
 * Vast AI nutzt native Pod-Endpoints für die Hauptausführung.
 *
 * Seit dem Umstieg auf „AI nur lokal“ ist das der PRIMÄRE LLM-Provider – der
 * einzige externe Weg (DeepSeek V4) ist per Default aus (Positivliste).
 */
class LocalGpuProvider implements ILlmProvider {
  readonly id = 'vast-local' as const;

  /** WICHTIG: Provider wird LAZY erzeugt, nicht als Klassenfeld. */
  private getProvider(): VastProvider {
    return new VastProvider('brain');
  }

  /** AI-P1-008: Der OpenAI-kompatible Brain-Endpoint. */
  private openAiUrl(): string | undefined {
    return envKey('VAST_BRAIN_OPENAI_URL') || undefined;
  }

  get available(): boolean {
    if (!isRoleAllowed('brain')) return false;
    if (this.openAiUrl()) return Boolean(this.apiKey());
    return this.getProvider().available;
  }

  /** DAW-Kommandos laufen auf audio-brain; ein Ausfall des brain-Pods darf sie nicht sperren. */
  private usesExecutor(req: LlmRequest): boolean {
    return usesVast() && req.execution === 'daw-commands';
  }

  availableFor(req: LlmRequest): boolean {
    if (!this.usesExecutor(req)) return this.available;
    return isRoleAllowed('brain') && this.getProvider().availableFor('gui.execute', brainModelDefaults().executor);
  }

  failureScope(req: LlmRequest): string {
    return this.usesExecutor(req) ? `${this.id}:executor` : this.id;
  }

  private apiKey(): string | undefined {
    // Gleicher Laufzeit-Token wie der native Pod-Pfad; nie ein Vast-Kontoschlüssel.
    return podToken() || undefined;
  }

  /** Modellwahl. */
  private modelFor(complexity: LlmComplexity): string {
    if (this.openAiUrl()) {
      return envKey('VAST_BRAIN_OPENAI_MODEL') || openAiCompatBrainModel();
    }
    if (usesVast()) return 'qwen38-27b-fp8';
    if (complexity === 'simple' && aiQualityTier() === 'standard') {
      return envKey('VAST_EXECUTOR_MODEL') || 'qwen3-4b';
    }
    return envKey('VAST_BRAIN_MODEL') || (fleetMode() === 'pods' ? 'qwen38-27b-fp8' : DEFAULT_MODELS['vast-local']);
  }

  async complete(req: LlmRequest): Promise<LlmCompletion> {
    const started = Date.now();
    const model = this.modelFor(req.complexity);
    if (this.usesExecutor(req)) {
      const executorModel = brainModelDefaults().executor;
      const result = await this.getProvider().run('gui.execute', executorModel, {
        instruction: req.prompt, format: 'daw_commands', allowedPluginCommands: PLUGIN_COMMAND_CATALOG,
        maxTokens: req.maxTokens ?? 256, ...(req.jsonSchema ? { jsonSchema: req.jsonSchema } : {}),
      }, req.signal);
      return { provider: this.id, text: extractWorkerText(result), latencyMs: Date.now() - started, model: executorModel };
    }
    const openAiUrl = this.openAiUrl();
    const enableThinking = req.reasoningEffort === 'high' || req.reasoningEffort === 'max';

    if (openAiUrl) {
      const url = `${openAiUrl.replace(/\/+$/, '')}/chat/completions`;
      let text: string;
      try {
        const resp = await postJson(
          url,
          { Authorization: `Bearer ${this.apiKey()}` },
          this.openAiBody(req, model, enableThinking, false),
          req.signal,
        );
        text = await extractText(resp);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : '';
        const detail = `${errorMessage} ${JSON.stringify(error)}`.trim();
        if (/does not exist|NotFoundError|worker_error/i.test(detail)) {
          throw new Error(
            `Brain-Endpoint lehnt Modell '${model}' ab (${detail.slice(0, 200)}). ` +
            'Pruefen: serviert der Endpoint dieses Modell? Stellschraube: VAST_BRAIN_OPENAI_MODEL ' +
            `(Endpoint-Modelle: GET ${openAiUrl.replace(/\/+$/, '')}/models).`,
          );
        }
        throw error;
      }
      return { provider: this.id, text: text!, latencyMs: Date.now() - started, model };
    }

    const result = await this.getProvider().run('llm', model, {
      prompt: req.prompt,
      maxTokens: req.maxTokens ?? 1024,
      temperature: req.temperature ?? 0.7,
      enableThinking,
      ...(req.jsonSchema ? { jsonSchema: req.jsonSchema } : {}),
    }, req.signal);
    return { provider: this.id, text: extractWorkerText(result), latencyMs: Date.now() - started, model };
  }

  /**
   * Request-Body für den OpenAI-kompatiblen vLLM-Weg (eine Stelle für
   * complete und completeStream).
   *
   * RT-AUDIT-P1-015: `jsonSchema` → vLLM Guided Decoding. Default `guided_json`
   * (worker-vllm); neuere vLLM-Versionen nehmen das OpenAI-Feld
   * `response_format: json_schema` – umschaltbar über
   * `VAST_BRAIN_GUIDED_MODE=response_format`. Nie beides gleichzeitig: vLLM
   * lehnt mehrere Guided-Decoding-Arten in einem Request ab.
   */
  private openAiBody(req: LlmRequest, model: string, enableThinking: boolean, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: 'user', content: req.prompt }],
      max_tokens: req.maxTokens ?? 1024,
      temperature: req.temperature ?? 0.7,
      // vLLM reicht das an das Qwen3-Chat-Template durch (kein <think>-Block).
      chat_template_kwargs: { enable_thinking: enableThinking },
    };
    if (stream) body.stream = true;
    if (req.jsonSchema) {
      if (envKey('VAST_BRAIN_GUIDED_MODE') === 'response_format') {
        body.response_format = { type: 'json_schema', json_schema: { name: 'daw_commands', schema: req.jsonSchema } };
      } else {
        body.guided_json = req.jsonSchema;
      }
    }
    return body;
  }

  /** Streaming geht nur über den OpenAI-kompatiblen vLLM-Weg. */
  canStream(): boolean {
    return Boolean(this.openAiUrl());
  }

  streamModel(req: LlmRequest): string {
    return this.modelFor(req.complexity);
  }

  /** RT-AUDIT-P1-015: Token-Strom vom vLLM-Brain (`stream: true`, SSE). */
  async *completeStream(req: LlmRequest): AsyncIterable<string> {
    const openAiUrl = this.openAiUrl();
    if (!openAiUrl) throw new Error('Brain-Streaming braucht VAST_BRAIN_OPENAI_URL (vLLM)');
    const enableThinking = req.reasoningEffort === 'high' || req.reasoningEffort === 'max';
    const resp = await postJson(
      `${openAiUrl.replace(/\/+$/, '')}/chat/completions`,
      { Authorization: `Bearer ${this.apiKey()}` },
      this.openAiBody(req, this.modelFor(req.complexity), enableThinking, true),
      req.signal,
    );
    yield* readOpenAiSse(resp);
  }
}

/**
 * Zieht den generierten Text aus der Worker-Antwort.
 * Der Worker liefert `{ status, task, model, result: { text } }`.
 */
export function extractWorkerText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    const record = result as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    const nested = record.result as Record<string, unknown> | undefined;
    if (nested && typeof nested.text === 'string') return nested.text;
  }
  return '';
}

export class LlmRouter {
  private providers = new Map<LlmProviderId, ILlmProvider>();
  /** INFRA-AI-004: ein Breaker je Provider – ein Ausfall zählt jetzt sichtbar. */
  private breakers = new Map<string, CircuitBreaker>();
  private costCounter = 0;

  constructor() {
    // Lokales Brain zuerst registrieren – es ist der primäre Provider.
    this.register(new LocalGpuProvider());
    // Einziger zulässiger externer Weg (RT-AUDIT-P1-014): DeepSeek V4, nur mit
    // Positivliste aktiv (siehe externalLlmAllowlist / rankProviders).
    this.register(new OpenAiCompatibleProvider('deepseek-flash', 'https://api.deepseek.com/chat/completions', 'DEEPSEEK_API_KEY'));
    this.register(new OpenAiCompatibleProvider('deepseek-pro', 'https://api.deepseek.com/chat/completions', 'DEEPSEEK_API_KEY'));
  }

  register(provider: ILlmProvider): void {
    this.providers.set(provider.id, provider);
  }

  /** Liefert alle registrierten Provider-IDs (für Admin-/Debug-Endpunkte). */
  providerIds(): LlmProviderId[] {
    return [...this.providers.keys()];
  }

  /**
   * Liefert die Provider in der gültigen Reihenfolge.
   *
   * Das lokale Brain (`vast-local`) steht immer vorn. DeepSeek V4 kommt nur
   * dazu, wenn es in der Positivliste steht (`AI_EXTERNAL_LLM_ALLOWLIST`).
   *
   * INFRA-AI-005: Die Qualitätsstufe der Einstellung verschiebt die Reihenfolge –
   * bei `high` (aiMONK = PRO) steht `deepseek-pro` vor `deepseek-flash`.
   */
  rankProviders(complexity: LlmComplexity, req?: LlmRequest): ILlmProvider[] {
    const base: LlmProviderId[] =
      complexity === 'complex'
        ? ['vast-local', 'deepseek-pro', 'deepseek-flash']
        : complexity === 'moderate'
          ? ['vast-local', 'deepseek-flash', 'deepseek-pro']
          : ['vast-local', 'deepseek-flash'];
    const order = aiQualityTier() === 'high' ? promoteQuality(base) : base;
    const allowed = externalLlmAllowlist();
    return order
      .filter((id) => LOCAL_LLM_PROVIDERS.has(id) || allowed.has(id as ExternalLlmProviderId))
      .map((id) => this.providers.get(id))
      .filter((p): p is ILlmProvider => p !== undefined && (req && p.availableFor ? p.availableFor(req) : p.available));
  }

  /** Breaker eines Providers (wird bei Bedarf angelegt). */
  private breakerFor(id: string): CircuitBreaker {
    const existing = this.breakers.get(id);
    if (existing) return existing;
    const breaker = new CircuitBreaker(`llm:${id}`);
    this.breakers.set(id, breaker);
    return breaker;
  }

  /** Zustand aller Breaker (Diagnose/Statusrouten, ohne Netzwerk). */
  breakerStates(): Record<string, BreakerState> {
    const states: Record<string, BreakerState> = {};
    for (const [id, breaker] of this.breakers) states[id] = breaker.getState();
    return states;
  }

  /**
   * INFRA-AI-004: Kosten je LLM-Aufruf erfassen. Vorher liefen LlmRouter-Aufrufe
   * am Kostenbuch vorbei (nur Orchestrator-Jobs wurden verbucht).
   */
  private recordCost(completion: LlmCompletion, complexity: LlmComplexity): void {
    this.costCounter += 1;
    const provider = completion.provider;
    if (provider === 'simulation') return;
    const model = completion.model ?? provider;
    try {
      llmCostTracker.record({
        jobId: `llm-${this.costCounter}`,
        sessionId: 'llm-router',
        provider,
        task: 'llm',
        model,
        gpuType: 'CPU',
        gpuRuntimeMs: Math.max(0, Math.round(completion.latencyMs)),
        inferenceMs: Math.max(0, Math.round(completion.latencyMs)),
        estimatedCostUsd: Number(llmCostTracker.estimateJobCostUsd('llm', provider, model).toFixed(6)),
      });
    } catch (error) {
      // Die Kostenbuchung darf den Aufruf nie verhindern.
      aiLogger.warn('llm cost record failed', { provider, complexity, error: (error as Error).message });
    }
  }

  /** Kostenzusammenfassung der LlmRouter-Aufrufe (Diagnose). */
  costSummary(): ReturnType<CostTracker['summary']> {
    return llmCostTracker.summary();
  }

  /** Befehl aus der KI-Simulation; `question` = verstanden, aber nicht sicher genug für einen Befehl. */
  private simulate(req: LlmRequest): { completion?: LlmCompletion; question?: string } {
    const engine = req.task && isPseudoGpuFallback() ? simulationEngine() : null;
    if (!engine) return {};
    const started = performance.now();
    try {
      const result = engine.understand(req.task!);
      if (!result.ok) return { question: result.question };
      const steps = req.execution === 'daw-commands'
        ? { commands: result.commands }
        : result.commands.map((command) => ({ ...command, prompt: req.task }));
      return { completion: { provider: 'simulation', model: SIMULATION_MODEL, text: JSON.stringify(steps), latencyMs: performance.now() - started } };
    } catch (error) {
      aiLogger.warn('ai simulation failed', { error: (error as Error).message });
      return {};
    }
  }

  async complete(req: LlmRequest): Promise<LlmCompletion> {
    const simulated = this.simulate(req);
    if (simulated.completion) return simulated.completion;
    const timeoutMs = req.timeoutMs ?? llmTimeoutMs();
    const { signal, dispose } = combineSignals(timeoutMs, req.signal);
    const request: LlmRequest = signal === req.signal ? req : { ...req, signal };
    try {
      const ranked = this.rankProviders(req.complexity, req);
      if (ranked.length === 0 && simulated.question) throw new SimulationQuestionError(simulated.question);
      if (ranked.length === 0) throw noProviderError();
      let lastError: unknown;
      for (const provider of ranked) {
        const breaker = this.breakerFor(provider.failureScope?.(req) ?? provider.id);
        if (breaker.getState() === 'OPEN') {
          aiLogger.warn('llm provider skipped: circuit breaker open', { provider: provider.id });
          lastError = new Error(`circuit breaker open: llm:${provider.id}`);
          continue;
        }
        try {
          const completion = await breaker.call(() => provider.complete(request), (error) => isCallerFault(error, signal));
          this.recordCost(completion, req.complexity);
          return completion;
        } catch (error) {
          lastError = error;
          aiLogger.warn('llm provider failed, trying next', {
            provider: provider.id,
            error: (error as Error).message,
          });
        }
      }
      // Abbruch (Zeitlimit/Aufrufer) klar benennen, damit Aufrufer nicht auf
      // einen Provider-Fehler schließen.
      if (signal.aborted && !req.signal?.aborted) throw new LlmTimeoutError(timeoutMs);
      throw lastError instanceof Error ? lastError : new Error('Alle LLM-Provider fehlgeschlagen.');
    } finally {
      dispose();
    }
  }

  /**
   * RT-AUDIT-P1-015: Streaming bis in die UI.
   *
   * Gleiche Provider-Kette, Breaker und Kostenbuchung wie `complete`. Jeder
   * Text-Delta geht sofort an `onToken`; das Ergebnis enthält den Gesamttext
   * und die gemessene Zeit bis zum ersten Token (`ttftMs`).
   *
   * Fallback-Regel: Ein Provider, der (noch) nicht streamen kann, wird über
   * `complete` bedient und liefert seinen Text als EIN Chunk – die UI bleibt
   * gleich. Ein Fehler VOR dem ersten Token führt zum nächsten Provider; ein
   * Abbruch MITTEN im Strom wird geworfen (kein doppelter, zusammengestückelter
   * Text in der UI).
   */
  async completeStream(req: LlmRequest, onToken: (token: string) => void): Promise<LlmCompletion> {
    const timeoutMs = req.timeoutMs ?? llmTimeoutMs();
    const { signal, dispose } = combineSignals(timeoutMs, req.signal);
    const request: LlmRequest = { ...req, signal, stream: true };
    try {
      const ranked = this.rankProviders(req.complexity, req);
      if (ranked.length === 0) throw noProviderError();
      let lastError: unknown;
      for (const provider of ranked) {
        const breaker = this.breakerFor(provider.failureScope?.(req) ?? provider.id);
        if (breaker.getState() === 'OPEN') {
          lastError = new Error(`circuit breaker open: llm:${provider.id}`);
          continue;
        }
        const streaming = typeof provider.completeStream === 'function' && (provider.canStream?.() ?? true);
        const started = Date.now();
        let ttftMs: number | undefined;
        let text = '';
        try {
          if (!streaming) {
            const completion = await breaker.call(() => provider.complete(request), (error) => isCallerFault(error, signal));
            ttftMs = completion.latencyMs;
            if (completion.text) onToken(completion.text);
            const result = { ...completion, ttftMs };
            this.recordCost(result, req.complexity);
            return result;
          }
          await breaker.call(async () => {
            for await (const token of provider.completeStream!(request)) {
              if (ttftMs === undefined) ttftMs = Date.now() - started;
              text += token;
              onToken(token);
            }
          }, (error) => isCallerFault(error, signal));
          const completion: LlmCompletion = {
            provider: provider.id,
            text,
            latencyMs: Date.now() - started,
            model: provider.streamModel?.(request),
            ttftMs,
          };
          this.recordCost(completion, req.complexity);
          return completion;
        } catch (error) {
          lastError = error;
          if (text.length > 0) throw error;
          aiLogger.warn('llm stream provider failed, trying next', { provider: provider.id, error: (error as Error).message });
        }
      }
      if (signal.aborted && !req.signal?.aborted) throw new LlmTimeoutError(timeoutMs);
      throw lastError instanceof Error ? lastError : new Error('Alle LLM-Provider fehlgeschlagen.');
    } finally {
      dispose();
    }
  }

  /**
   * RT-AUDIT-P1-014: „Zweites Augenpaar“. Fragt das lokale Brain UND – nur wenn
   * per Positivliste freigeschaltet – DeepSeek V4 Pro parallel und liefert beide
   * Antworten getrennt (kein Zusammenmischen, der Mensch vergleicht).
   * Ist DeepSeek nicht freigeschaltet oder ohne Key, ist `second` null.
   */
  async secondOpinion(req: LlmRequest): Promise<{
    primary: LlmCompletion | { error: string };
    second: LlmCompletion | { error: string } | null;
  }> {
    const local = this.providers.get('vast-local');
    const pro = this.providers.get('deepseek-pro');
    const externalAllowed = externalLlmAllowlist().has('deepseek-pro') && Boolean(pro?.available);
    const run = async (provider: ILlmProvider | undefined): Promise<LlmCompletion | { error: string }> => {
      if (!provider || !provider.available) return { error: 'Provider nicht verfügbar' };
      const timeoutMs = req.timeoutMs ?? llmTimeoutMs();
      const { signal, dispose } = combineSignals(timeoutMs, req.signal);
      try {
        const completion = await this.breakerFor(provider.id).call(() => provider.complete({ ...req, signal }), (error) => isCallerFault(error, signal));
        this.recordCost(completion, req.complexity);
        return completion;
      } catch (error) {
        // Die Rohmeldung kann Text des Anbieters enthalten: nur ins Log.
        console.warn(`[llm-router] Zweitmeinung ${provider.id}:`, (error as Error).message.slice(0, 200));
        return { error: publicReason(error) };
      } finally {
        dispose();
      }
    };
    const [primary, second] = await Promise.all([
      run(local),
      externalAllowed ? run(pro) : Promise.resolve(null),
    ]);
    return { primary, second };
  }

  /**
   * MOA/MCP-Planung: lokales Brain zuerst, DeepSeek V4 nur per Positivliste.
   */
  async plan(task: string, maxTokens = 1024): Promise<LlmCompletion> {
    const prompt =
      'Du bist der MOA/MCP-Planer von audioMONASTRY. Zerlege die Aufgabe in klare ' +
      'Einzelschritte und antworte NUR als JSON-Array (keine Erklärung, kein Markdown): ' +
      '[{"pluginId":"string","command":"string","prompt":"string"}] . Aufgabe: ' + task;
    return this.complete({ prompt, complexity: 'moderate', maxTokens, temperature: 0.3, reasoningEffort: 'low' });
  }
}

export const llmRouter = new LlmRouter();
