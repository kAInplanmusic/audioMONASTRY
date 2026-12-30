import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { BACKEND_MAIN_HEADER_BYTES, BACKEND_MAIN_PATH, decodeBackendMainInput, type BackendMainRate, type BackendMainRole } from '../src/core/transport/backendMainProtocol';
import { BackendMainWorkerClient, type WorkerBlock } from './backendMainWorkerClient';
import { encodeMainFlacBlock } from './backendMainFlac';
import { mainThreadCpu, mainCgroupCpu } from './backendMainCpu';
import { encodeMissingByTrack } from '../src/core/audio/backendMainGapStats';
import { encodeLeadByTrack } from '../src/core/audio/backendMainLatency';
import type { MainProcessorSnapshot, ProcessorPlugin } from './backendMainProcessors';

type MaybePromise<T> = T | Promise<T>;
export interface BackendMainAccess<P> { principal: P; session: string; role: BackendMainRole; plugin?: string }
export interface BackendMainTransportOptions<P> {
  authenticate(request: IncomingMessage): MaybePromise<P | null>;
  /** Must verify session membership and, for contributors, the current canonical plugin lock/grant. */
  authorize(access: BackendMainAccess<P>): MaybePromise<boolean>;
  sampleRate?: (session: string) => BackendMainRate;
  /** Synchronous authoritative state, read immediately before aligned audio is rendered. */
  processorSnapshot?: (session: string) => MainProcessorSnapshot;
  /** Auto starts with FLAC, falling back to byte-exact PCM24 when encoding cannot keep up. */
  encoding?: 'auto' | 'flac' | 'pcm24';
  /** Diagnostics only; no authorization or scheduling decisions derive from this callback. */
  onWorkerCreated?: (worker: BackendMainWorkerClient) => void;
  onMetrics?: (value: unknown) => void;
  /** Messwerte des fertigen Main (Pegel, Arbeit der Master-Stufe) für alle Mitglieder, höchstens alle 100 ms; keine Audiodaten. */
  onTelemetry?: (session: string, value: Record<string, unknown>) => void;
  /** Lautsprecher-Ausgang (dspMONK `output`) nur für das PA-Gerät; gleicher `version`-Wert = unverändert. */
  speakerOutput?: (session: string) => SpeakerOutput | null;
  encodeFlac?: (pcm: Buffer, sampleRate: BackendMainRate) => Promise<Buffer>;
  /**
   * Event-driven authorization cache (TODO 3.2). When given, the transport subscribes
   * and every event synchronously drops all cached verdicts (fail-closed: event kind
   * and scope are not interpreted). Without it every block asks `authorize` again.
   */
  authorizationEvents?: (invalidate: (event: BackendMainAuthEvent) => void) => () => void;
  /** Meldet jede angenommene Plugin-Einstellung: Main übernimmt sie sofort in seine Zeitachse statt erst beim nächsten 100-ms-Abgleich. */
  settingsEvents?: (changed: () => void) => () => void;
  /** Synchronous per-block fence for a cached verdict (membership, lock owner, mode, delegation expiry). */
  confirmCached?: (access: BackendMainAccess<P>) => boolean;
  /** Backstop: a cached verdict is re-validated with `authorize` after this age (default 1000 ms). */
  authorizationBackstopMs?: number;
}
export interface SpeakerOutput { version: number; settings: unknown; files: readonly string[]; file(id: string): string | null }
export interface BackendMainAuthEvent { type: string; plugin?: string; userId?: string }
const BACKEND_MAIN_AUTH_BACKSTOP_MS = 1000;
/** Nach einem Worker-Absturz startet die nächste Verbindung Main neu – höchstens so oft je Zeitfenster. */
const MAIN_RESTART_LIMIT = 3;
const MAIN_RESTART_WINDOW_MS = 10 * 60_000;
/** Abstand der Messwerte an die Mitglieder (`onTelemetry`). */
const TELEMETRY_MS = 100;
interface Client<P> { streamId: string; ws: WebSocket; access: BackendMainAccess<P>; pending: Buffer[]; inFlight: Set<Buffer>; pendingBytes: number; processing: boolean; speakerVersion?: number; speakerFiles?: Set<string> }
interface Session<P> { mixer: BackendMainWorkerClient; clients: Set<Client<P>>; timer: ReturnType<typeof setInterval>; sequence: number; idleTicks: number; raw: boolean; fallbackReason?: 'encoder-slow' | 'encoder-delayed'; encodeMs?: number; output: Promise<void>; queuedBytes: number; renderedFrames: number; sentFrames: number; failed: boolean; /** Zeitpunkte der Neustarts nach Absturz (performance.now). */ restarts: number[]; withheldBlocks: number; taintUntilFrame: number; resetAudioSource: (plugin: string) => Promise<number>; sources: Map<string,Client<P>>; playback: Map<Client<P>, { playedFrame: number; scheduledEndFrame: number; wall: number }> }

/** Produces one complete, independently decodable FLAC stream with 24-bit samples (in-process, no ffmpeg spawn). */
export function encodeMainFlac(pcm: Buffer, sampleRate: BackendMainRate): Promise<Buffer> {
  try { return Promise.resolve(encodeMainFlacBlock(pcm, sampleRate)); } catch (error) { return Promise.reject(error); }
}

/** Attach only to a server that authenticates the HTTP upgrade. No identity is accepted from query parameters. */
export function attachBackendMainTransport<P>(server: Server, options: BackendMainTransportOptions<P>): { close(): void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 192000 * 6 / 4 + BACKEND_MAIN_HEADER_BYTES, perMessageDeflate: false });
  const sessions = new Map<string, Session<P>>(); let closed = false;
  // Cache per access object (= one source or receiver connection). The epoch rises on
  // every authority event; an entry is only valid for the epoch it was asked in.
  const authCache = new Map<BackendMainAccess<P>, { epoch: number; at: number }>();
  let authEpoch = 0;
  const backstopMs = Math.max(1, options.authorizationBackstopMs ?? BACKEND_MAIN_AUTH_BACKSTOP_MS);
  const unsubscribeAuth = options.authorizationEvents?.(() => { authEpoch++; authCache.clear(); });
  const cachedAuthorize = async (access: BackendMainAccess<P>): Promise<boolean> => {
    if (!unsubscribeAuth) return await options.authorize(access);
    const entry = authCache.get(access);
    if (entry && entry.epoch === authEpoch && performance.now() - entry.at < backstopMs) {
      let confirmed = false;
      try { confirmed = !options.confirmCached || options.confirmCached(access) === true; } catch { /* fail-closed */ }
      if (confirmed) return true;
    }
    authCache.delete(access);
    // An event during the await makes the answer stale: ask once more, then refuse.
    for (let attempt = 0; attempt < 2; attempt++) {
      const epoch = authEpoch, at = performance.now();
      let allowed = false;
      try { allowed = await options.authorize(access) === true; } catch { /* fail-closed */ }
      if (!allowed) return false;
      if (epoch === authEpoch) { authCache.set(access, { epoch, at }); return true; }
    }
    return false;
  };
  function sessionFor(id: string): Session<P> {
    const existing = sessions.get(id); if (existing && !existing.failed) return existing;
    const restarts = (existing?.restarts ?? []).filter(at => performance.now() - at < MAIN_RESTART_WINDOW_MS);
    if (existing) {
      // Absturz: Alle alten Verbindungen sind bereits mit 1011 geschlossen. Die neue Verbindung
      // bekommt eine frische Epoche und erfährt deren Frame über `ready`; Quellen und Empfänger
      // werden wie beim ersten Verbinden neu geprüft. Eine Absturzschleife bleibt gesperrt.
      if (restarts.length >= MAIN_RESTART_LIMIT) return existing;
      restarts.push(performance.now()); sessions.delete(id);
      console.warn(`[backend-main] Mixer nach Absturz neu gestartet (${restarts.length}/${MAIN_RESTART_LIMIT})`);
    }
    if (sessions.size >= 32) throw new Error('Main session limit');
    const session: Session<P> = { mixer: undefined as unknown as BackendMainWorkerClient, clients: new Set(), sequence: 0, idleTicks: 0, raw: options.encoding === 'pcm24', timer: undefined as unknown as ReturnType<typeof setInterval>, output: Promise.resolve(), queuedBytes: 0, renderedFrames: 0, sentFrames: 0, failed: false, restarts, withheldBlocks: 0, taintUntilFrame: 0, resetAudioSource: async () => 0, playback: new Map(), sources: new Map() };
    const fail = (error: Error) => {
      if (session.failed || closed) return; session.failed = true;
      if (process.env.BACKEND_MAIN_AUDIT === '1') console.log('R14-FATAL '+JSON.stringify({wall:Date.now(),error:String(error)}));
      clearInterval(session.timer); session.mixer.close();
      for (const client of session.clients) client.ws.close(1011, 'Main audio worker/output failed');
      // Keep the failed epoch: sessionFor() decides whether a new connection may restart it (bounded).
    };
    /** Active processor in the rendered snapshot whose current authority (active + epoch) differs. */
    const staleProcessor = (rendered: MainProcessorSnapshot): string | null => {
      const current = options.processorSnapshot?.(id) ?? {};
      for (const [plugin, config] of Object.entries(rendered)) {
        const now = current[plugin as ProcessorPlugin];
        if (config?.active && (!now?.active || now.epoch !== config.epoch)) return plugin;
      }
      return null;
    };
    // Revoked PCM can remain in shared effect/filter/limiter memory. Fail closed until the worker
    // acknowledges a full DSP-state reset; all blocks rendered before that worker frame are withheld.
    let pendingDspResets = 0, resetBoundary = 0, currentBlock: WorkerBlock | undefined;
    const resetAudioSource = (plugin: string): Promise<number> => {
      session.taintUntilFrame = Number.POSITIVE_INFINITY;
      pendingDspResets++;
      const reset = session.mixer.revokeSource(plugin).then(frame => {
        resetBoundary = Math.max(resetBoundary, frame);
        pendingDspResets--;
        if (pendingDspResets === 0) session.taintUntilFrame = resetBoundary;
        return frame;
      }).catch(error => { fail(error instanceof Error ? error : new Error(String(error))); throw error; });
      return reset;
    };
    session.resetAudioSource = resetAudioSource;
    const withhold = (reason: string): void => {
      if (currentBlock && /^(source|contributor)/.test(reason)) session.taintUntilFrame = Math.max(session.taintUntilFrame, currentBlock.startFrame + 2 * currentBlock.frames);
      session.withheldBlocks++;
      if (process.env.BACKEND_MAIN_AUDIT === '1') console.log('R14-WITHHELD '+JSON.stringify({wall:Date.now(),reason}));
      session.mixer.snapshot(options.processorSnapshot?.(id) ?? {});
    };
    /** Expired source: remove its queued PCM and reset every stateful DSP stage before publishing again. */
    const revokeSource = (plugin: string, source: Client<P> | undefined): void => {
      if (source) evict(session, source, 'Main authorization expired', false);
      void resetAudioSource(plugin).catch(() => {});
    };
    /** Spitzenwerte über das Meldeintervall halten, damit zwischen zwei Meldungen nichts verloren geht. */
    let held: Record<string, number> | null = null, heldFrames = 0;
    const report = (result: WorkerBlock): void => {
      if (!options.onTelemetry) return;
      const { peakL, peakR, rmsL, rmsR, clipped, truePeakL } = result.waveform;
      const { makeupDb, ...reductions } = result.master ?? {};
      const values = { peakL, peakR, rmsL, rmsR, clipped, truePeakL, ...reductions };
      held ??= {};
      for (const [key, value] of Object.entries(values)) {
        if (value !== undefined) held[key] = key === 'clipped' ? (held[key] ?? 0) + value : Math.max(held[key] ?? 0, value);
      }
      heldFrames += result.frames;
      if (heldFrames / session.mixer.sampleRate * 1000 < TELEMETRY_MS) return;
      const value = { type: 'waveform-peak', ...held, ...(makeupDb !== undefined ? { makeupDb } : {}), frame: result.startFrame + result.frames - heldFrames, frames: heldFrames, sampleRate: session.mixer.sampleRate };
      held = null; heldFrames = 0;
      try { options.onTelemetry(id, value); } catch { /* Anzeige darf Main nie stoppen */ }
    };
    const publish = async (result: WorkerBlock) => {
      if (session.failed || closed) return;
      currentBlock = result;
      if (result.startFrame < session.taintUntilFrame) return withhold('tail of a withheld revoked contribution');
      // One verdict per source/receiver and block. With authority events the verdict comes
      // from the event-invalidated cache (no await of `authorize` in steady state); a revoke
      // event clears it synchronously, so the next block re-asks and stops (≤ one block).
      let verdicts = new Map<BackendMainAccess<P>, Promise<boolean>>();
      // Authority epoch the verdicts were taken in; an event afterwards invalidates them for this block.
      let verdictEpoch = authEpoch;
      const authorized = (access: BackendMainAccess<P>): Promise<boolean> => {
        let verdict = verdicts.get(access);
        if (!verdict) { verdict = cachedAuthorize(access); verdicts.set(access, verdict); }
        return verdict;
      };
      // A block rendered under a source generation or processor authority that is no longer
      // current is withheld (never published). The Main epoch itself stays alive: a legitimate
      // handover, mode re-send or reconnect must not end Main for every listener (R10 proof).
      for (const plugin of result.sourceIds) if (session.sources.get(plugin)?.streamId!==result.streamIds[plugin]) return withhold(`source generation changed: ${plugin}`);
      for(const plugin of result.sourceIds) { const source=session.sources.get(plugin); if(!source||!await authorized(source.access)) { revokeSource(plugin, source); return withhold(`source authority expired: ${plugin}`); } }
      const stale = staleProcessor(result.snapshot);
      if (stale) return withhold(`processor authority changed: ${stale}`);
      let contributorExpired: string | null = null;
      for (const client of [...session.clients]) {
        if (client.access.role === 'contributor' && !await authorized(client.access)) {
          evict(session, client);
          if (result.sourceIds.includes(client.access.plugin!)) contributorExpired = client.access.plugin!;
        }
      }
      if (contributorExpired) return withhold(`contributor authority changed: ${contributorExpired}`);
      report(result);
      const receivers = [...session.clients].filter(c => c.access.role !== 'contributor' && c.ws.readyState === WebSocket.OPEN);
      if (!receivers.length) return;
      const pcm = Buffer.from(result.pcm), raw = session.raw, started = performance.now();
      const payload = raw ? pcm : await (options.encodeFlac ?? encodeMainFlac)(pcm, session.mixer.sampleRate);
      const elapsed = performance.now() - started;
      // Encoder budget relative to the block duration (TODO 3.3): one block late = delayed, >80 % = slow.
      const blockMs = result.frames / session.mixer.sampleRate * 1000;
      const delayedTicks = raw ? 0 : Math.floor(elapsed / blockMs);
      if (!raw && options.encoding !== 'flac' && (delayedTicks > 0 || elapsed > 0.8 * blockMs)) {
        session.raw = true; session.fallbackReason = delayedTicks ? 'encoder-delayed' : 'encoder-slow'; session.encodeMs = elapsed;
      }
      // Processor epochs and source generations are rechecked after encoding.
      const staleAfter = staleProcessor(result.snapshot);
      if (staleAfter) return withhold(`processor authority changed during encoding: ${staleAfter}`);
      // Authority recheck before publishing (TODO 3.2 rest): an authority event since the
      // verdicts were taken (render/encode/await window) drops them; sources and receivers are
      // asked again until a pass completes without a further event. Without an event the
      // verdicts are already settled, so the steady state adds no authorize call and no wait.
      let receiversAllowed = 0;
      for (let attempt = 0; ; attempt++) {
        if (attempt >= 3) return withhold('authority kept changing before publish');
        const epoch = authEpoch;
        if (epoch !== verdictEpoch) { verdicts = new Map(); verdictEpoch = epoch; }
        for (const plugin of result.sourceIds) { const source=session.sources.get(plugin); if (!source || source.streamId!==result.streamIds[plugin] || !await authorized(source.access)) { if (source && source.streamId===result.streamIds[plugin]) revokeSource(plugin, source); return withhold(`source authority expired during encoding: ${plugin}`); } }
        receiversAllowed = 0;
        for (let i = 0; i < receivers.length; i++) {
          const client = receivers[i]!;
          if (!await authorized(client.access)) { client.ws.close(1008, 'Main authorization expired'); receivers[i] = undefined as unknown as Client<P>; continue; }
          receiversAllowed++;
        }
        if (authEpoch === epoch) break;
      }
      // Synchronous publication fence: no await from here to the last send, so no authority
      // event can interleave. A source whose cached verdict fails the synchronous check
      // (owner, mode, delegation expiry) is not published; only this block is withheld.
      if (options.confirmCached) {
        for (const plugin of result.sourceIds) {
          const source = session.sources.get(plugin)!;
          let ok = false;
          try { ok = options.confirmCached(source.access) === true; } catch { /* fail-closed */ }
          if (!ok) { revokeSource(plugin, source); return withhold(`source authority revoked before publish: ${plugin}`); }
        }
      }
      if (!receiversAllowed) return;
      const sequence = session.sequence++;
      const meta = JSON.stringify({ type: 'chunk', delayedTicks, sequence, startFrame: result.startFrame, frames: result.frames, sampleRate: session.mixer.sampleRate, format: raw ? 's24le' : 'flac', ...(raw && session.fallbackReason ? { fallbackReason: session.fallbackReason } : {}), ...(!raw || session.encodeMs !== undefined ? {encodeMs: !raw ? elapsed : session.encodeMs} : {}), clippedSamples: result.clippedSamples, missingSamples: result.missingSamples, missingByTrack: encodeMissingByTrack(result.missingSamplesByTrack), ...(result.leadByTrack ? { leadByTrack: encodeLeadByTrack(new Map(Object.entries(result.leadByTrack))) } : {}), renderedFrames: session.renderedFrames, sentFrames: result.startFrame + result.frames, lagMs: result.lagMs, ...(typeof result.serverMs === 'number' && Number.isFinite(result.serverMs) ? { serverMs: result.serverMs } : {}) });
      for (const client of receivers) {
        if (!client) continue;
        if (closed || session.failed || client.ws.readyState !== WebSocket.OPEN) continue;
        if (client.ws.bufferedAmount + session.queuedBytes > 2 * 1024 * 1024) { client.ws.close(1013, 'Main receiver too slow'); continue; }
        client.ws.send(meta); client.ws.send(payload, {binary:true});
        // R16 §P3: telemetry after the audio chunk, so a receiver that expects
        // meta+binary back to back keeps its pairing. Numbers only, no audio frames.
        client.ws.send(JSON.stringify({type:'waveform-peak',sequence,...result.waveform}));
        session.sentFrames = result.startFrame + result.frames;
      }
    };
    session.mixer = new BackendMainWorkerClient(options.sampleRate?.(id) ?? 96000, {
      block: result => {
        session.renderedFrames = result.renderedFrames;
        session.queuedBytes += result.pcm.byteLength;
        session.output = session.output.then(() => publish(result)).catch(fail).finally(() => { session.queuedBytes -= result.pcm.byteLength; session.mixer.ack(result.pcm.byteLength); });
      },
      error: fail,
      metrics: worker => {
        const value = {type:'main-metrics',wall:Date.now(),worker,mainCpu:mainThreadCpu(),cgroupCpu:mainCgroupCpu(),renderedFrames:session.renderedFrames,sentFrames:session.sentFrames,withheldBlocks:session.withheldBlocks,played:[...session.playback.values()]};
        options.onMetrics?.(value);
        if (process.env.BACKEND_MAIN_AUDIT === '1') console.log('R14-METRICS '+JSON.stringify(value));
      },
    }, undefined, options.processorSnapshot?.(id) ?? {});
    options.onWorkerCreated?.(session.mixer);
    let checking = false;
    session.timer = setInterval(() => {
      if (!session.clients.size && ++session.idleTicks >= 30) { clearInterval(session.timer); session.mixer.close(); sessions.delete(id); return; }
      if (session.clients.size) session.idleTicks = 0;
      if (checking || session.failed) return;
      checking = true;
      for (const client of session.clients) syncSpeaker(client, id);
      void (async () => {
        for (const client of [...session.clients]) if (client.access.role === 'contributor' && !await cachedAuthorize(client.access)) evict(session,client);
        session.mixer.snapshot(options.processorSnapshot?.(id) ?? {});
        session.mixer.pruneDrainedTracks(new Set([...session.clients].filter(c=>c.access.role==='contributor').map(c=>c.access.plugin!)));
      })().catch(fail).finally(()=>{checking=false;});
    },100); session.timer.unref();
    sessions.set(id, session); return session;
  }
  /** Lautsprecher-Stand und benutzte FIR-Dateien ans PA-Gerät: Stand sofort, Dateien einzeln, damit der Ton nicht staut. */
  function syncSpeaker(client: Client<P>, id: string): void {
    if (client.access.role !== 'pa' || client.ws.readyState !== WebSocket.OPEN) return;
    const output = options.speakerOutput?.(id);
    if (!output) return;
    if (client.speakerVersion !== output.version) {
      client.speakerVersion = output.version;
      client.ws.send(JSON.stringify({ type: 'speaker-output', settings: output.settings }));
    }
    const sent = client.speakerFiles ??= new Set(), next = output.files.find(file => !sent.has(file));
    if (!next || client.ws.bufferedAmount > 256 * 1024) return;
    const data = output.file(next);
    if (data === null) return;
    sent.add(next);
    client.ws.send(JSON.stringify({ type: 'speaker-fir', id: next, data }));
  }
  function evict(session: Session<P>, client: Client<P>, reason = 'Main authorization expired', resetAudio = true): void {
    authCache.delete(client.access);
    if (!session.clients.delete(client)) return;
    if (client.access.role === 'contributor' && client.access.plugin) {
      if (session.sources.get(client.access.plugin) === client) session.sources.delete(client.access.plugin);
      if (resetAudio) void session.resetAudioSource(client.access.plugin).catch(() => {});
    }
    client.ws.close(1008, reason);
  }
  /** Late or overlapping input of a still authorized source: drop only this source, Main keeps running. */
  function dropSource(session: Session<P>, client: Client<P>, reason: string): void {
    authCache.delete(client.access);
    if (!session.clients.delete(client)) return;
    session.mixer.removeTrack(client.access.plugin!);
    client.ws.close(1008, reason);
  }
  const upgrade = (req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost'); if (url.pathname !== BACKEND_MAIN_PATH) return;
    const role = url.searchParams.get('role'), id = url.searchParams.get('session'), plugin = url.searchParams.get('plugin') ?? undefined;
    if (!id || !/^[\w-]{1,128}$/.test(id) || !['contributor', 'pa', 'monitor'].includes(role ?? '') || (role === 'contributor' && (!plugin || !/^[\w-]{1,64}$/.test(plugin))) || (role !== 'contributor' && plugin)) { socket.destroy(); return; }
    void (async () => {
      const principal = await options.authenticate(req); if (principal == null) throw new Error('Unauthenticated');
      const access: BackendMainAccess<P> = { principal, session: id, role: role as BackendMainRole, plugin };
      if (!await options.authorize(access) || closed || socket.destroyed) throw new Error('Unauthorized');
      const session = sessionFor(id);
      await session.mixer.ready;
      if (session.failed) throw new Error('Main audio epoch failed; explicit session restart required');
      if (role === 'contributor') {
        for (;;) {
          const previous = [...session.clients].find(c => c.access.role === 'contributor' && c.access.plugin === plugin);
          if (!previous) break;
          const stillAllowed = await Promise.resolve().then(() => options.authorize(previous.access)).catch(() => false);
          if (!session.clients.has(previous)) continue;
          if (stillAllowed) throw new Error('Main contributor already connected');
          evict(session, previous);
        }
        if (!await options.authorize(access) || closed || socket.destroyed) throw new Error('Unauthorized');
        if ([...session.clients].some(c => c.access.role === 'contributor' && c.access.plugin === plugin)) throw new Error('Main contributor already connected');
      }
      if (session.clients.size >= 24) throw new Error('Main connection limit');
      await session.mixer.state();
      if (!await options.authorize(access) || closed || session.failed || socket.destroyed) throw new Error('Main authority changed during worker handshake');
      // No await between this uniqueness fence and synchronous registration.
      if (role === 'contributor' && [...session.clients].some(c=>c.access.role==='contributor'&&c.access.plugin===plugin)) throw new Error('Main contributor already connected');
      // A closed predecessor whose authority has ended since may still sit in the queue or DSP memory: fail
      // closed. First joins and rejoins under a valid authority must not touch the running Main.
      const ended = role === 'contributor' ? session.sources.get(plugin!) : undefined;
      if (ended) {
        if (!await Promise.resolve().then(() => options.authorize(ended.access)).catch(() => false)) {
          if (session.sources.get(plugin!) === ended) session.sources.delete(plugin!);
          await session.resetAudioSource(plugin!);
        }
        // Awaited since the fence above: repeat it before the synchronous registration.
        if (!await options.authorize(access) || closed || session.failed || socket.destroyed) throw new Error('Main authority changed during source handover');
        if ([...session.clients].some(c => c.access.role === 'contributor' && c.access.plugin === plugin)) throw new Error('Main contributor already connected');
      }
      wss.handleUpgrade(req, socket, head, ws => {
        if (role === 'contributor') session.mixer.removeTrack(plugin!);
        const client: Client<P> = { streamId: randomUUID(), ws, access, pending: [], inFlight: new Set(), pendingBytes: 0, processing: false }; session.clients.add(client);
        if (role === 'contributor') session.sources.set(plugin!,client);
        ws.send(JSON.stringify({ type: 'ready', sampleRate: session.mixer.sampleRate, channels: 2, format: 's24le', frame: session.mixer.frame }));
        syncSpeaker(client, id);
        ws.on('error', () => {}); ws.on('close', () => {
          session.clients.delete(client); session.playback.delete(client); authCache.delete(access);
          if (role === 'contributor') {
            // Stays registered: its queued tail plays out, and every block still checks this authority.
            void Promise.resolve().then(() => options.authorize(access)).catch(() => false).then(allowed => {
              if (!allowed && ![...session.clients].some(c => c.access.role === 'contributor' && c.access.plugin === plugin)) return session.resetAudioSource(plugin!);
              return undefined;
            }).catch(() => {});
          }
        });
        ws.on('message', (data, binary) => {
          if (!binary && role === 'pa') {
            try {
              if (data.toString().length > 1024) throw new Error('Oversized playback report');
              const report = JSON.parse(data.toString()); const previous = session.playback.get(client);
              if (report.type !== 'playback-progress' || report.sampleRate !== session.mixer.sampleRate || ![report.playedFrame,report.scheduledEndFrame,report.queuedFrames].every(x=>Number.isSafeInteger(x)&&x>=0) || report.playedFrame > report.scheduledEndFrame || report.scheduledEndFrame > session.sentFrames || report.queuedFrames !== report.scheduledEndFrame-report.playedFrame || (previous && report.playedFrame<previous.playedFrame)) throw new Error('Invalid playback progress');
              session.playback.set(client,{playedFrame:report.playedFrame,scheduledEndFrame:report.scheduledEndFrame,wall:Date.now()});
            } catch { client.ws.close(1008,'Invalid playback report'); }
            return;
          }
          if (!binary || role !== 'contributor' || client.pending.length + client.inFlight.size >= 128) { ws.close(1008, 'Invalid Main input'); return; }
          const packet = Buffer.isBuffer(data) ? data : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)]);
          if (!decodeBackendMainInput(packet)) { ws.close(1008, 'Invalid Main packet'); return; }
          if (client.pendingBytes + packet.byteLength > 1024 * 1024) { ws.close(1008, 'Main input queue full'); return; }
          client.pending.push(packet); client.pendingBytes += packet.byteLength;
          if (client.processing) return;
          client.processing = true;
          void (async () => {
            while (client.pending.length && session.clients.has(client) && ws.readyState === WebSocket.OPEN) {
              const next = client.pending.shift()!;
              // Reserve the same original packet/byte budget through authorization and acknowledgement.
              client.inFlight.add(next);
              let allowed = false;
              try { allowed = await options.authorize(access); } catch { /* Authorization failure remains fail-closed. */ }
              if (!allowed || !session.clients.has(client) || ws.readyState !== WebSocket.OPEN) {
                client.inFlight.delete(next); client.pendingBytes -= next.byteLength; evict(session, client); return;
              }
              // MessagePort preserves enqueue order. An ACK must not limit the next packet's submission.
              const decoded = decodeBackendMainInput(next);
              if (!decoded) { evict(session, client, 'Invalid Main packet'); return; }
              void session.mixer.enqueue(plugin!, decoded.sequence, decoded.startFrame, decoded.pcm, client.streamId, decoded.shift)
                .catch(() => dropSource(session, client, `Main input rejected: frame ${decoded.startFrame}, mixer ${session.mixer.frame}`))
                .finally(() => { if (client.inFlight.delete(next)) client.pendingBytes -= next.byteLength; });
            }
          })().catch(() => evict(session, client)).finally(() => { client.pendingBytes -= client.pending.reduce((sum, item) => sum + item.byteLength, 0); client.pending = []; client.processing = false; });
        });
      });
    })().catch(() => socket.destroy());
  };
  server.on('upgrade', upgrade);
  const unsubscribeSettings = options.settingsEvents?.(() => {
    for (const [id, session] of sessions) if (session.clients.size && !session.failed) session.mixer.snapshot(options.processorSnapshot?.(id) ?? {});
  });
  return { close() { closed = true; unsubscribeAuth?.(); unsubscribeSettings?.(); authCache.clear(); server.off('upgrade', upgrade); for (const session of sessions.values()) { clearInterval(session.timer); session.mixer.close(); for (const client of session.clients) client.ws.terminate(); } sessions.clear(); wss.close(); } };
}
