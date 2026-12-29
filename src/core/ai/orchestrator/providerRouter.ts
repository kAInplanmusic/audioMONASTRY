/**
 * audioMONASTRY · AI Orchestrator – Provider Router
 * ==================================================
 * Zentrale Provider-Wahl. Vast AI ist der primaere GPU-Provider.
 * Lokaler Provider (PseudoGpuInstanz) bleibt als Fallback.
 */
import { llmRouter } from '../LlmRouter';
import { aiLogger } from './aiLogger';
import { assertGpuEndpointBudget } from '../../../config/aiInfrastructure';
import { CircuitBreaker } from './circuitBreaker';
import { GPU_ROLE_LIST, auditRoleEndpointIds } from './endpointRegistry';
import { isPreemptionError } from './podJobQueue';
import { fleetMode } from './podRouting';
import { VastProvider } from './vastProvider';
import { blockMessage, isAiDisabled, isPseudoGpuFallback } from '../aiGate';
import { describeMeasurement, SIMULATION_MODEL, simulationEngine, type MeasuredAudio } from '../simulation/simulationEngine';
import { anyPodRoutedToSim, taskRoutedToSim } from './podRoleRouting';
import { AiProviderError, isCallerFault, type AiProviderId, type AiTask, type IAiProvider } from './types';

// ---------------------------------------------------------------------------
// Local/Deterministischer Provider (DAW bleibt ohne Cloud nutzbar)
// ---------------------------------------------------------------------------
class LocalProvider implements IAiProvider {
  readonly id = 'local' as const;

  get available(): boolean {
    return true;
  }

  canRun(task: AiTask): boolean {
    // Betreiber 2026-12-26: fehlt im Pod-Betrieb ein Pod, kommt ein klarer Fehler statt eines als
    // erledigt gemeldeten Text-Platzhalters. Gilt auch bei „KI aus“ und in der Simulation: dort
    // kam sonst die Eingabe als Ergebnis zurück (Verkabelungslauf 2026-12-29).
    if (fleetMode() === 'pods') return false;
    // Pseudogpuinstanz: Unterstuetzt alle CPU-faehigen Tasks
    // Visual-Tasks (image.generate, video.generate, video.abstract) benoetigen GPU
    const cpuOnlyTasks: AiTask[] = [
      'llm', 'nlu', 'gui.execute',
      'audio.generate', 'audio.master', 'audio.upsample',
      'stem.separate',
      'audio.classify', 'audio.embed', 'audio.analyze',
      'audio.transcribe', 'audio.diarize', 'audio.understand',
      'tts', 'song', 'sing',
      'multimodal', 'agent.orchestrate',
    ];
    return cpuOnlyTasks.includes(task);
  }

  estimateCostUsd(): number {
    return 0;
  }

  async run(task: AiTask, _model: string, input: unknown): Promise<unknown> {
    const prompt = typeof input === 'string' ? input : JSON.stringify(input ?? {});
    
    if (task === 'llm' || task === 'nlu') {
      // Bestehender lokaler/deterministischer Pfad wird über den LlmRouter abgedeckt.
      throw new AiProviderError(this.id, 'LOCAL_LLM_NOT_DIRECT', 'LLM lokal über LlmRouter', false);
    }
    
    // Pseudogpuinstanz: CPU-basierte Fallbacks für Audio-Tasks
    return { provider: 'local', text: prompt, hint: 'deterministischer Fallback (PseudogpuInstanz)', task };
  }
}

// ---------------------------------------------------------------------------
// PseudogpuInstanz - CPU-Fallback-Architektur
// Dockt an die KI-Schnittstellen der App an und steuert grundlegende Funktionen
// anstatt KI-Inferenz durchzufuehren.
// 
// UNTERSTUETZTE PLUGIN-BEFEHLE (aus PLUGIN_COMMAND_CATALOG):
// - transport: set_tempo, play, stop
// - mixer: gain, fade_in_main, channel
// - drop: pattern, auto_drop, status
// - song: generate, status
// - eq: shift_gain(bands, deltaDb)
// - master: preset, status
// - spatial: setup(id), mode
// - syntisampler: note(freq), trigger, pattern_four, pattern_random, pattern_break
// - drumsampler: kit(kit), pattern_random, trigger
// - instru: program(program)
// - record: start, stop, status
// ---------------------------------------------------------------------------
class PseudoGpuProvider implements IAiProvider {
  readonly id = 'pseudoGpu' as const;

  get available(): boolean {
    // AUDIT-2026-12-02: NUR im Modus "AI simulation" (pseudo-gpu). Vorher war die
    // Bedingung vertauscht (`!isPseudoGpuFallback()`): im Modus "AI on" stand
    // dieser Provider als erster Kandidat vor der Vast-Flotte und beantwortete
    // Song-/TTS-/Analyse-Auftraege mit "unavailable"-Platzhaltern, ohne dass ein
    // Pod je gefragt wurde. Im Simulationsmodus dagegen war er abgeschaltet.
    // Spiegelbild zu VastProvider.available (dort: pseudo-gpu -> nicht verfuegbar).
    // TODO 3.6: zusätzlich, wenn eine Rolle per Routing-Schalter auf `sim` steht.
    return isPseudoGpuFallback() || anyPodRoutedToSim();
  }

  canRun(task: AiTask): boolean {
    // Unterstuetzt alle nicht-visuellen Tasks
    // Whisper und Demucs sind ausgeschlossen
    const visualTasks: AiTask[] = ['image.generate', 'video.generate', 'video.abstract'];
    const unavailableTasks: AiTask[] = ['stem.separate', 'audio.transcribe']; // Kein Whisper/Demucs
    if (visualTasks.includes(task) || unavailableTasks.includes(task)) return false;
    // Global simuliert: alle Tasks; sonst nur Tasks einer per Schalter simulierten Rolle.
    return isPseudoGpuFallback() || taskRoutedToSim(task);
  }

  estimateCostUsd(_task: AiTask, _model?: string): number {
    // CPU-Kosten sind vernachlaessigbar (~0.001-0.01 €/h)
    return 0.001;
  }

  /**
   * Zwei Arten von Antworten, nichts dazwischen: gemessen/verstanden auf der CPU, oder `unavailable`.
   * Ein `success` ohne Ergebnis und Festwerte (früher 120 BPM, C, „instrumental“) gibt es nicht mehr.
   */
  async run(task: AiTask, model: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw new AiProviderError('pseudoGpu', 'ABORTED', 'Request aborted', false);
    const payload = typeof input === 'object' && input !== null ? input as Record<string, unknown> : {};
    const started = performance.now();
    const base = () => ({ provider: 'pseudoGpu', model: SIMULATION_MODEL, requestedModel: model, simulated: true, latencyMs: Math.round(performance.now() - started) });
    switch (task) {
      case 'gui.execute': return { ...this.understand(payload), ...base() };
      case 'audio.analyze': {
        const m = await this.measure(task, payload, signal);
        return {
          status: 'success', measurementOnly: true, bpm: m.bpm, key: m.key, camelot: m.camelot, loudnessLufs: m.loudnessLufs, peakDbfs: m.peakDbfs, rms: m.rms,
          durationSeconds: m.durationSeconds, analyzedSeconds: m.analyzedSeconds, transientStrength: m.transientStrength, labels: describeMeasurement(m), ...base(),
        };
      }
      case 'audio.classify':
        return { status: 'success', measurementOnly: true, labels: describeMeasurement(await this.measure(task, payload, signal)), ...base() };
      case 'audio.understand': {
        const m = await this.measure(task, payload, signal);
        const [first, second] = describeMeasurement(m);
        return {
          status: 'success', measurementOnly: true,
          text: `Gemessen, nicht gehört: ${m.bpm === null ? 'kein klares Tempo' : `${m.bpm} BPM`}, Tonart ${m.key} (Camelot ${m.camelot}), `
            + `${m.loudnessLufs === null ? 'Lautheit nicht messbar' : `${m.loudnessLufs} LUFS`}, Spitze ${m.peakDbfs.toFixed(1)} dBFS. Klang vor allem ${first.label}, dann ${second.label}.`,
          ...base(),
        };
      }
      case 'llm':
      case 'nlu':
        throw new AiProviderError('pseudoGpu', 'LOCAL_LLM_NOT_DIRECT', 'LLM lokal über LlmRouter', false);
      default:
        return { status: 'unavailable', message: `${task} braucht die GPU-Flotte und ist in der Simulation nicht verfügbar.`, ...base() };
    }
  }

  private understand(payload: Record<string, unknown>): Record<string, unknown> {
    const instruction = String(payload.instruction ?? payload.text ?? '').trim();
    if (!instruction) throw new AiProviderError('pseudoGpu', 'INVALID_INPUT', 'gui.execute: instruction fehlt', false);
    const result = simulationEngine()?.understand(instruction);
    if (!result) return { status: 'unavailable', command: null, commands: [], message: 'Befehlsverständnis läuft nur auf dem App-Server.' };
    if (!result.ok) return { status: 'question', command: null, commands: [], message: result.question };
    return { status: 'proposed', command: result.commands[0].command, pluginId: result.commands[0].pluginId, commands: result.commands, confidence: result.confidence };
  }

  private async measure(task: AiTask, payload: Record<string, unknown>, signal?: AbortSignal): Promise<MeasuredAudio> {
    // Gleiche Felder wie der GPU-Pod (`_audio_bytes`): `audio` oder `audioBase64`.
    const audio = payload.audio || payload.audioBase64;
    if (typeof audio !== 'string' || !audio) throw new AiProviderError('pseudoGpu', 'INVALID_INPUT', `${task}: audio fehlt`, false);
    const engine = simulationEngine();
    if (!engine) throw new AiProviderError('pseudoGpu', 'NOT_AVAILABLE', 'Audio-Messung läuft nur auf dem App-Server.', false);
    try { return await engine.measure(audio, signal); }
    catch (error) { throw new AiProviderError('pseudoGpu', signal?.aborted ? 'ABORTED' : 'MEASUREMENT_FAILED', (error as Error).message, false); }
  }
}

// Pseudo-GPU-Modus: eine Quelle fuer alle Provider (aiGate.getAiOperatingMode,
// liest AI_MODE/AI_OPERATING_MODE und Laufzeit-Umschaltung ueber aiMONK).

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export class ProviderRouter {
  // 8-Rollen-GPU-Flotte auf Vast AI.
  private providers: IAiProvider[] = [
    // Pseudogpuinstanz als CPU-Fallback (hoher Prioritaetsrank, vor Vast)
    new PseudoGpuProvider(),
    ...GPU_ROLE_LIST.map((role) => new VastProvider(role.role)),
    new LocalProvider(),
  ];
  private breakers = new Map<string, CircuitBreaker>();

  constructor() {
    // Harter Kostenregel: hoechstens so viele GPU-Endpoints wie Flotten-Rollen.
    assertGpuEndpointBudget();
    // INFRA-VAST-007: Waechter gegen doppelt belegte Endpoint-IDs. Der
    // dokumentierte Legacy-Migrationspfad (RP_ENDPOINT_ID biegt alle acht Rollen
    // auf EENEN Endpoint) ist erlaubt und wird nur laut gemeldet; zwei EXPLIZITE
    // Rollen-IDs auf derselben ID sind eine Fehlkonfiguration und brechen hier ab
    // - lieber beim Start als mit doppelt abgerechneten Endpoints im Betrieb.
    auditRoleEndpointIds();
  }

  register(provider: IAiProvider): void {
    this.providers = [provider, ...this.providers.filter((p) => p.id !== provider.id)];
  }

  /** Liefert alle Provider, die den Task ausfuehren koennen (in Prioritaets-Reihenfolge). */
  candidates(task: AiTask, model?: string, input?: unknown): IAiProvider[] {
    return this.providers.filter((p) => p.canRun(task) && (p.availableFor?.(task, model, input) ?? p.available));
  }

  async run(task: AiTask, model: string, input: unknown, signal?: AbortSignal): Promise<{ provider: AiProviderId; result: unknown }> {
    if (task === 'llm' || task === 'nlu') {
      const completion = await llmRouter.complete({
        prompt: String((input as { prompt?: string })?.prompt ?? input ?? ''),
        complexity: (input as { complexity?: 'simple' | 'moderate' | 'complex' })?.complexity ?? 'moderate',
        signal,
      });
      return { provider: completion.provider === 'simulation' ? 'pseudoGpu' : completion.provider, result: completion };
    }
    const ranked = this.candidates(task, model, input);
    if (ranked.length === 0 && fleetMode() === 'pods' && isAiDisabled()) {
      throw new AiProviderError('local', 'AI_DISABLED', blockMessage('AI_DISABLED'), false);
    }
    if (ranked.length === 0) throw new AiProviderError('local', 'NO_PROVIDER', `kein Provider für Task ${task}`, false);
    let lastError: Error | null = null;
    for (const provider of ranked) {
      const scope = provider.failureScope?.(task, model, input) ?? provider.id;
      const breaker = this.breakers.get(scope) ?? new CircuitBreaker(scope);
      this.breakers.set(scope, breaker);
      // FLEET-P1-009: Eine Unterbrechung zugunsten von TTS ist kein Provider-
      // Fehler (Breaker zaehlt sie nicht) und darf NICHT auf den lokalen
      // Fallback fallen - sonst endete ein LEGO-Auftrag still mit Text statt
      // Audio. Der Aufrufer bekommt die Wiederholungsmeldung.
      let preempted: unknown = null;
      try {
        const result = await breaker.call(async () => {
          try {
            return await provider.run(task, model, input, signal);
          } catch (error) {
            if (!isPreemptionError(error)) throw error;
            preempted = error;
            return null;
          }
        }, (error) => isCallerFault(error, signal));
        if (preempted) throw preempted;
        return { provider: provider.id, result };
      } catch (error) {
        if (isPreemptionError(error)) throw error;
        lastError = error as Error;
        aiLogger.warn('provider failed, trying next', { provider: provider.id, task, model, error: (error as Error).message });
      }
    }
    throw lastError ?? new AiProviderError('local', 'ALL_PROVIDERS_FAILED', `alle Provider für ${task} fehlgeschlagen`, true);
  }
}