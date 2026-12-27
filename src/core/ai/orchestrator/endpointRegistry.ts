/**
 * audioMONASTRY · AI-Orchestrator – GPU-Rollen-Registry
 * =====================================================
 * Einzige Quelle der Wahrheit darüber, welche Flotten-Rolle
 *   - welchen Serverless-Endpoint besitzt,
 *   - welches VRAM-Budget und welche Vast-GPU-Pool-ID sie hat,
 *   - welche AI-Tasks sie bedienen darf,
 *   - welche Modelle sie vorlädt.
 *
 * Die Task-Mengen der Rollen sind DISJUNKT: pro Task gibt es genau eine
 * zuständige Rolle. Das hält das Routing eindeutig und verhindert, dass ein
 * Task versehentlich auf einem Endpoint landet, der sein Modell nicht hat.
 *
 * Migrationspfad: fehlt eine rollenspezifische Endpoint-ID, fällt JEDE Rolle
 * auf `VAST_ENDPOINT_ID` zurück (Legacy-Single-Endpoint-Modus, z. B. der
 * bestehende H200-Endpoint). Der Cutover ist damit ohne Codeänderung möglich.
 */
import { GPU_ROLE_IDS, endpointNameForRole, type GpuRoleId } from '../../../config/aiInfrastructure';
import { aiLogger } from './aiLogger';
import type { AiTask } from './types';
import podFleet from '../../../../deploy/gpu/pod-fleet.json';

/**
 * Vorladelisten kommen aus EINER Quelle: `deploy/gpu/pod-fleet.json`
 * (`pods[].models` je `aiRole`). Diese Tabelle sagt nur, welche Pod-`aiRole`s
 * eine logische GPU-Rolle abdecken. Rollen ohne Pod (Visual-Rollen, seit
 * 2026-11-13 entfernt) haben keine Vorladeliste.
 */
export const GPU_ROLE_POD_AI_ROLES: Readonly<Record<GpuRoleId, readonly string[]>> = {
  brain: ['brain', 'executor'],
  ears: ['ears'],
  voiceGen: ['voiceGen'],
  music: ['music'],
  imageHq: [],
  videoReal: [],
  videoAbstract: [],
  orchestrator: ['executor'],
};

interface FleetPodSpec { aiRole?: string; models?: readonly string[] }

/** Modelle der Pods mit den angegebenen `aiRole`s (Reihenfolge der Tabelle, ohne Dubletten). */
function preloadFromPodFleet(
  aiRoles: readonly string[],
  pods: readonly FleetPodSpec[] = (podFleet as { pods: FleetPodSpec[] }).pods,
): string[] {
  const out: string[] = [];
  for (const aiRole of aiRoles) {
    const pod = pods.find((entry) => entry.aiRole === aiRole);
    if (!pod) throw new Error(`pod-fleet.json: keine Pod-Rolle mit aiRole '${aiRole}'`);
    for (const model of pod.models ?? []) if (!out.includes(model)) out.push(model);
  }
  return out;
}

const preloadFor = (role: GpuRoleId): readonly string[] => preloadFromPodFleet(GPU_ROLE_POD_AI_ROLES[role]);

/** Vollständige Beschreibung einer Flotten-Rolle. */
export interface GpuRoleDefinition {
  role: GpuRoleId;
  /** Menschenlesbares Label (Logs, perforMONK, Doku). */
  label: string;
  /** Vast-Serverless-Endpoint-Name (Deploy-Namenskonvention). */
  endpointName: string;
  /** env-Variable, die die Endpoint-ID dieser Rolle hält. */
  endpointIdEnv: string;
  /**
   /** GEPINNTE Vast-GPU (Anzeigename), keine Pool-ID: 'NVIDIA A40' fuer die
   * 48-GB-Rollen, 'NVIDIA GeForce RTX 4090' fuer die Video-Rollen.
   * Ein Pool waehlt die guenstigste Karte seiner Klasse und kann auf eine andere
   * Karte derselben Klasse ausweichen; gepinnt ist genau eine Karte
   * (Betreiber-Vorgabe 2026-10-11: 48-GB-Instanz unter 1 EUR/h, keine
   * Ausweichkarte). Nebenwirkung: ist die Karte ausgebucht, startet kein Worker
   * statt eines Ausweich-Workers.
   */
  gpuId: string;
  /** GPUs pro Worker (1; nur der Brain-Upgrade-Pfad nutzt 2). */
  gpuCount: number;
  /** Physisches VRAM-Budget der Rolle in GB (Spiegel des Rollen-Manifests). */
  vramBudgetGb: number;
  /**
   * Idle-Fenster in Sekunden: so lange bleibt ein Worker nach dem letzten Job
   * am Leben und wird WEITER ABGERECHNET. Spiegel von
   * `ROLE_DEFAULTS[<rolle>].idleTimeout` (Deploy) und
   * `roles.<rolle>.idleTimeoutSeconds` (Manifest) – live verifiziert 2026-09-20.
   */
  idleTimeoutSeconds: number;
  /** Tasks, die ausschließlich diese Rolle ausführt. */
  tasks: readonly AiTask[];
  /** Modelle, die der Rollen-Worker beim Session-Wake vorlädt. */
  preload: readonly string[];
  /**
   * Wie die Rolle geweckt wird:
   *  - `task`     – der Worker kennt unseren `warmup`-Task und lädt die
   *                 Preload-Modelle in den VRAM (unser eigenes Image).
   *  - `endpoint` – fremder/vorgefertigter Worker (ComfyUI/Hub), der unser
   *                 Protokoll NICHT kennt: Wecken ist hier nur `workersMin=1`,
   *                 ein `warmup`-Job würde als ungültiger Request enden.
   */
  warmupMode: 'task' | 'endpoint';
  /** Primäres LLM dieser Rolle (nur brain) – `moderate`/`complex`. */
  brainModel?: string;
  /** Schneller Ausführer derselben Familie (nur brain) – `simple`. */
  executorModel?: string;
}

/**
 * Task-Mengen sind disjunkt. `llm` gehört dem Gehirn, `audio.*` den
 * Ohren, Erzeugung/Trennung der Voice-/Generierungs-Rolle.
 */
export const GPU_ROLES: Record<GpuRoleId, GpuRoleDefinition> = {
  brain: {
    role: 'brain',
    label: 'aiMONK Gehirn (lokales LLM)',
    endpointName: endpointNameForRole('brain'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_BRAIN',
    gpuId: 'NVIDIA A40',
    gpuCount: 1,
    vramBudgetGb: 48,
    idleTimeoutSeconds: 15,
    tasks: ['llm', 'gui.execute'],
    warmupMode: 'task',
    preload: preloadFor('brain'),
    brainModel: preloadFromPodFleet(['brain'])[0],
    executorModel: preloadFromPodFleet(['executor'])[0],
  },
  ears: {
    role: 'ears',
    label: 'Audio-Intelligence (STT, Embeddings, Klassifikation)',
    endpointName: endpointNameForRole('ears'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_EARS',
    gpuId: 'NVIDIA A40',
    gpuCount: 1,
    vramBudgetGb: 48,
    idleTimeoutSeconds: 15,
    tasks: [
      'audio.classify',
      'audio.transcribe',
      'audio.embed',
      'audio.analyze',
      'audio.diarize',
      'audio.understand',
    ],
    warmupMode: 'task',
    preload: preloadFor('ears'),
  },
  voiceGen: {
    role: 'voiceGen',
    label: 'Voice & Generierung (TTS, Gesang, Song, SFX, Stems)',
    endpointName: endpointNameForRole('voiceGen'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_VOICE',
    gpuId: 'NVIDIA A40',
    gpuCount: 1,
    vramBudgetGb: 48,
    idleTimeoutSeconds: 120,
    tasks: ['tts', 'audio.generate', 'stem.separate', 'audio.master', 'audio.upsample'],
    warmupMode: 'task',
    preload: preloadFor('voiceGen'),
  },
  music: {
    role: 'music',
    label: 'Musik-Generierung (ACE-Step 1.5 XL + LM-Planer + Genre-LoRAs) + Gesang (Bark-small)',
    endpointName: endpointNameForRole('music'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_MUSIC',
    gpuId: 'NVIDIA A40',
    gpuCount: 1,
    vramBudgetGb: 48,
    idleTimeoutSeconds: 120,
    tasks: ['sing', 'song'],
    // Vorgefertigter ACE-Step-ComfyUI-Worker (Hub): kennt unseren `warmup`-Task
    // nicht, wird nur per workersMin geweckt.
    warmupMode: 'endpoint',
    preload: preloadFor('music'),
  },
  imageHq: {
    role: 'imageHq',
    label: 'Bild-Generierung (FLUX.1-dev komprimiert + Qwen-Image-2512 + ControlNet/IP-Adapter)',
    endpointName: endpointNameForRole('imageHq'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_IMAGE',
    gpuId: 'NVIDIA A40',
    gpuCount: 1,
    vramBudgetGb: 48,
    idleTimeoutSeconds: 120,
    tasks: ['image.generate'],
    // Vorgefertigter ComfyUI-Worker: kennt unseren `warmup`-Task nicht.
    warmupMode: 'endpoint',
    preload: preloadFor('imageHq'),
  },
  videoReal: {
    role: 'videoReal',
    label: 'Video photorealistisch (Wan 2.2 A14B)',
    endpointName: endpointNameForRole('videoReal'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_VIDEO_REAL',
    // INFRA-RUNPOD-002: Ada-Klasse wie LIVE (RTX 4090/5090) – die Wan-Images
    // sind auf CUDA 12.8/Ada ausgelegt, 4090 Serverless 1,10 $/h vs. 5090 1,58 $/h.
    gpuId: 'NVIDIA GeForce RTX 4090',
    gpuCount: 1,
    vramBudgetGb: 24,
    idleTimeoutSeconds: 120,
    tasks: ['video.generate'],
    // Vorgefertigter Wan2.2-Worker: kennt unseren `warmup`-Task nicht.
    warmupMode: 'endpoint',
    preload: preloadFor('videoReal'),
  },
  videoAbstract: {
    role: 'videoAbstract',
    label: 'Video abstrakt/stylisiert (LTXVideo 13B)',
    endpointName: endpointNameForRole('videoAbstract'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_VIDEO_ABSTRACT',
    // INFRA-RUNPOD-002: ADA_24 wie videoReal (gleiches Wan-Worker-Image, live RTX 4090).
    gpuId: 'NVIDIA GeForce RTX 4090',
    gpuCount: 1,
    vramBudgetGb: 24,
    idleTimeoutSeconds: 120,
    tasks: ['video.abstract'],
    // Vorgefertigter ComfyUI-Worker: kennt unseren `warmup`-Task nicht.
    warmupMode: 'endpoint',
    preload: preloadFor('videoAbstract'),
  },
  orchestrator: {
    role: 'orchestrator',
    label: 'AI-Orchestrator (MoA aus 3 Modellfamilien + MCP-Tools)',
    endpointName: endpointNameForRole('orchestrator'),
    endpointIdEnv: 'VAST_ENDPOINT_ID_ORCHESTRATOR',
    gpuId: 'NVIDIA A40',
    gpuCount: 1,
    vramBudgetGb: 48,
    idleTimeoutSeconds: 120,
    tasks: ['agent.orchestrate'],
    warmupMode: 'task',
    preload: preloadFor('orchestrator'),
  },
};

/**
 * Tasks, die länger als ein `runsync`-Fenster dauern können. Sie laufen über
 * `POST /run` + Polling auf `GET /status/{id}`.
 *
 * `llm` gehört dazu: ein kalter Brain-Worker lädt beim ersten Aufruf die
 * Gewichte (bei 14B fp16 zweistellige GB) – das sprengt das runsync-Fenster.
 * Warme Worker antworten zwar schneller, aber der Kalte Fall darf nicht brechen.
 */
export const LONG_RUNNING_TASKS: ReadonlySet<AiTask> = new Set<AiTask>([
  'llm',
  'gui.execute',
  'audio.master',
  'audio.upsample',
  'song',
  'sing',
  'audio.generate',
  'stem.separate',
  // Visual-Rollen: FLUX/Wan/LTX brauchen pro Bild bzw. Clip deutlich mehr
  // Zeit als das runsync-Fenster zulaesst (Diffusion ueber viele Schritte).
  'image.generate',
  'video.generate',
  'video.abstract',
]);

/** Alle Rollen in Anzeige-Reihenfolge. */
export const GPU_ROLE_LIST: readonly GpuRoleDefinition[] = GPU_ROLE_IDS.map((id) => GPU_ROLES[id]);

/**
 * Aufgaben ohne Runtime-Handler auf der Flotte (TODO.md Abschnitt 4, Phase 3):
 * kein Pod-Image bedient sie, und kein App-Pfad sendet sie. Sie sind deshalb aus
 * der Freigabe genommen (fail-closed) statt still auf eine Rolle zu laufen, die
 * sie nicht versteht.
 */
export const DISABLED_AI_TASKS: Readonly<Partial<Record<AiTask, string>>> = {
  nlu: "Aufgabe 'nlu' ist nicht freigegeben: kein Pod der KI-Flotte hat dafür einen Handler (für Sprachverständnis 'llm' verwenden).",
  multimodal: "Aufgabe 'multimodal' ist nicht freigegeben: kein Pod der KI-Flotte hat dafür einen Handler (für Audio-Verständnis 'audio.understand' verwenden).",
};

/**
 * Aufgaben, die einer Rolle zugeordnet sind, für die das Pod-Image aber keinen Handler hat
 * (`HANDLERS` in services/audiomonastry-ai-runtime/handlers.py). Sie gehen nie an einen Pod,
 * sonst würde eine GPU für einen sicheren Fehlschlag geweckt; die Simulation darf sie weiter
 * beantworten. Abgleich: tests/toolHandlerContract.test.ts.
 */
export const TASKS_WITHOUT_POD_HANDLER: ReadonlySet<AiTask> = new Set<AiTask>([
  'audio.classify', 'audio.transcribe', 'audio.diarize', 'audio.upsample',
  'agent.orchestrate', 'image.generate', 'video.generate', 'video.abstract',
]);

/** Klartext-Sperrgrund, wenn der Task aus der Freigabe genommen ist, sonst null. */
export function disabledTaskReason(task: string): string | null {
  return (DISABLED_AI_TASKS as Record<string, string | undefined>)[task] ?? null;
}

/** Zuständige Rolle für einen Task (oder null, wenn keiner Rolle zugeordnet). */
export function roleForTask(task: AiTask): GpuRoleId | null {
  for (const role of GPU_ROLE_LIST) {
    if (role.tasks.includes(task)) return role.role;
  }
  return null;
}

/** Definitionsgemäß zuständige Rolle; wirft, wenn der Task unbekannt ist. */
export function requireRoleForTask(task: AiTask): GpuRoleDefinition {
  const disabled = disabledTaskReason(task);
  if (disabled) throw new Error(disabled);
  const role = roleForTask(task);
  if (!role) throw new Error(`kein GPU-Rollen-Endpoint für Task ${task}`);
  return GPU_ROLES[role];
}

/** Browser-sicher (siehe vastProvider.env): im Client gibt es kein `process`. */
function env(name: string): string {
  if (typeof process === 'undefined' || !process.env) return '';
  return (process.env[name] ?? '').trim();
}

/** Aufgelöste Rolle mit konkreter Endpoint-ID. */
export interface ResolvedGpuRole extends GpuRoleDefinition {
  /** Endpoint-ID oder '' wenn nicht konfiguriert. */
  endpointId: string;
  /** true, wenn die Rolle auf VAST_ENDPOINT_ID zurückfällt (Legacy-Modus). */
  usingLegacyEndpoint: boolean;
}

/**
 * Liest für jede Rolle die Endpoint-ID aus der Umgebung. Ohne
 * rollenspezifische ID wird `VAST_ENDPOINT_ID` als gemeinsamer Fallback
 * verwendet (bestehender Endpoint bleibt damit lauffähig).
 */
export function resolveGpuRoles(): ResolvedGpuRole[] {
  const legacy = env('VAST_ENDPOINT_ID');
  return GPU_ROLE_LIST.map((role) => {
    const own = env(role.endpointIdEnv);
    const usingLegacy = !own && Boolean(legacy);
    if (usingLegacy) {
      aiLogger.warn('gpu role using legacy single endpoint', {
        role: role.role,
        env: role.endpointIdEnv,
        fallback: 'VAST_ENDPOINT_ID',
      });
    }
    return { ...role, endpointId: own || legacy, usingLegacyEndpoint: usingLegacy };
  });
}

/** Eine Endpoint-ID, die von mehreren Rollen benutzt wird (INFRA-VAST-007). */
interface EndpointIdCollision {
  endpointId: string;
  roles: GpuRoleId[];
  /**
   * true, wenn ALLE beteiligten Rollen über den dokumentierten Legacy-Fallback
   * (`VAST_ENDPOINT_ID`) kommen – der gewollte Migrationspfad.
   */
  legacy: boolean;
}

/** Ergebnis des Endpoint-ID-Wächters (reiner Zustandsbericht, kein Netzwerk). */
export interface RoleEndpointAudit {
  /** false = mindestens ein nicht-legitimer Konflikt (Rollen ohne Legacy-Modus). */
  ok: boolean;
  /** true, wenn mindestens eine Rolle auf VAST_ENDPOINT_ID zurückfällt. */
  legacyFallback: boolean;
  collisions: EndpointIdCollision[];
  /** Klartext für Logs/Statusantworten. */
  message: string;
}

/**
 * Wächter gegen doppelt belegte Endpoint-IDs (INFRA-VAST-007).
 *
 * Zwei Rollen auf derselben ID sind gefährlich, weil Task-Mengen, `workersMin`
 * und VRAM-Budget je Rolle als disjunkt bzw. rollen-eigen gelten: ein Wecken der
 * einen Rolle skaliert die andere mit, und die Endpoint-Kosten werden doppelt
 * verbucht. Die Regel ist deshalb zweistufig, weil ein Fall GEWOLLT ist:
 *
 *   - **Reine Legacy-Gruppe** (alle Beteiligten ohne eigene Rollen-ID): erlaubt
 *     und nur LAUT gemeldet (warn) – `VAST_ENDPOINT_ID` biegt im Migrationspfad
 *     alle acht Rollen auf einen Endpoint (`usingLegacyEndpoint`).
 *   - **Gruppe mit mindestens einer explizit gesetzten Rollen-ID**: Fehler
 *     (z. B. `VAST_ENDPOINT_ID_IMAGE` == `VAST_ENDPOINT_ID_VIDEO_REAL`). Eine Zeile
 *     Env kann das versehentlich erzeugen; sie ist nie ein Migrationspfad,
 *     deshalb bricht `strict` (Default) hier ab.
 *
 * Aufruf beim Start von `ProviderRouter` (hart) und in `fleetStatus()`
 * (`strict: false`, nur Bericht).
 */
export function auditRoleEndpointIds(
  options: { roles?: readonly ResolvedGpuRole[]; strict?: boolean } = {},
): RoleEndpointAudit {
  const resolved = options.roles ?? resolveGpuRoles();
  const byEndpoint = new Map<string, ResolvedGpuRole[]>();
  for (const role of resolved) {
    if (!role.endpointId) continue;
    const group = byEndpoint.get(role.endpointId) ?? [];
    group.push(role);
    byEndpoint.set(role.endpointId, group);
  }

  const collisions: EndpointIdCollision[] = [];
  for (const [endpointId, group] of byEndpoint) {
    if (group.length < 2) continue;
    collisions.push({
      endpointId,
      roles: group.map((role) => role.role),
      legacy: group.every((role) => role.usingLegacyEndpoint),
    });
  }

  const legacyCollisions = collisions.filter((collision) => collision.legacy);
  const hardCollisions = collisions.filter((collision) => !collision.legacy);
  const legacyFallback = resolved.some((role) => role.usingLegacyEndpoint);

  if (legacyCollisions.length > 0) {
    aiLogger.warn('gpu roles share the legacy single endpoint (erlaubt, Migrationspfad)', {
      endpointId: legacyCollisions[0].endpointId,
      roles: legacyCollisions[0].roles,
      hint: 'Sobald die Endpoints existieren, VAST_ENDPOINT_ID_<ROLLE> setzen',
    });
  }
  if (hardCollisions.length > 0) {
    aiLogger.error('gpu roles share one endpoint without legacy mode', {
      collisions: hardCollisions.map((collision) => ({
        endpointId: collision.endpointId,
        roles: collision.roles,
      })),
    });
  }

  const messages: string[] = [];
  if (legacyCollisions.length > 0) {
    messages.push(
      `Legacy-Modus: ${legacyCollisions[0].roles.length} Rollen teilen sich VAST_ENDPOINT_ID `
      + `(${legacyCollisions[0].endpointId}) – gewollter Migrationspfad.`,
    );
  }
  for (const collision of hardCollisions) {
    messages.push(
      `Rollen ${collision.roles.join(', ')} zeigen ohne Legacy-Modus auf denselben Endpoint `
      + `${collision.endpointId} – je Rolle eine eigene Endpoint-ID setzen (VAST_ENDPOINT_ID_*).`,
    );
  }

  const ok = hardCollisions.length === 0;
  if (!ok && (options.strict ?? true)) {
    throw new Error(`Endpoint-ID-Konflikt: ${messages[messages.length - 1]}`);
  }
  return {
    ok,
    legacyFallback,
    collisions,
    message: messages.join(' ') || 'Jede Rolle hat eine eigene Endpoint-ID.',
  };
}

