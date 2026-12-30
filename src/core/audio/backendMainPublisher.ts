import type { PluginAudioBlock } from '../../plugins/plugin_interface';
import { BACKEND_MAIN_HEADROOM_MAX, BACKEND_MAIN_HEADROOM_SHIFT, BACKEND_MAIN_PATH, BACKEND_MAIN_RATES, encodeBackendMainInput, type BackendMainReady } from '../transport/backendMainProtocol';
import type { MainTransportTicket } from '../transport/backendMainClient';
import type { BackendMainSourceId } from './backendMainAdapter';
import { BackendMainResampler } from './backendMainResampler';
import type { BackendMainTimeline } from './backendMainTimeline';
import { BACKEND_MAIN_RESAMPLER_LOOKAHEAD_FRAMES, reportBackendMainPublisherLatency } from './backendMainLatency';

export interface BackendMainPublisherDependencies {
  requestTicket: (plugin: BackendMainSourceId) => Promise<MainTransportTicket>;
  createSocket: (url: string) => WebSocket;
  origin: string;
  onError?: (error: Error) => void;
  /** TODO 3.5: gemeldete Verarbeitungslatenz der Kette bis zum Abgriff (Frames, Quellrate); Standard 0. */
  pluginLatencyFrames?: () => number;
  /** Gemeinsame Achse aller Quellen dieses Geräts; ohne sie startet die Quelle für sich (Server + 1 s). */
  timeline?: BackendMainTimeline;
  /** Uhr für die Versatzmessung (Tests); Standard `performance.now`. */
  now?: () => number;
}
export interface BackendMainPublisher {
  send(block: PluginAudioBlock): void;
  close(): void;
  /** Samples jenseits ±4,0 (+12,04 dBFS), die trotz Headroom begrenzt wurden. */
  getClipCount(): number;
  /** TODO 3.1: Samples über ±1,0, die per Headroom-Paket (`BMA2`) unbegrenzt zum Master gingen. */
  getOverCount(): number;
}
const MAX_PENDING_BYTES = 1024 * 1024;

/** Opens a contributor only after the server supplies its actual format and timeline. */
export async function openBackendMainPublisher(deps: BackendMainPublisherDependencies, plugin: BackendMainSourceId): Promise<BackendMainPublisher> {
  const ticket = await deps.requestTicket(plugin);
  if (ticket.role !== 'contributor' || ticket.plugin !== plugin || !ticket.ticket || !ticket.session) throw new Error('Invalid Main contributor ticket');
  const url = new URL(BACKEND_MAIN_PATH, deps.origin);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Invalid Main origin');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('ticket', ticket.ticket); url.searchParams.set('session', ticket.session);
  url.searchParams.set('role', ticket.role); url.searchParams.set('plugin', plugin);
  const socket = deps.createSocket(url.toString());
  return new Promise((resolve, reject) => {
    let closed = false, ready = false, sequence = 0, frame = 0, rate = 0;
    let resampler: BackendMainResampler | null = null, sourceRate = 0;
    // TODO 3.4: vorbelegte Float32-Puffer je Kanal statt JS-Zahlenarrays (Eingänge sind Float32 → bitgleich).
    let pending: [Float32Array, Float32Array] = [new Float32Array(0), new Float32Array(0)];
    let pendingStart = 0, pendingLength = 0;
    let pcm = new Uint8Array(0);
    let leaveTimeline: (() => void) | null = null;
    const timeout = setTimeout(() => fail(new Error('Main contributor ready timeout')), 5000);
    /** Einmalig beim Ende, egal von welcher Seite. */
    const end = (): boolean => {
      if (closed) return false;
      closed = true; clearTimeout(timeout); leaveTimeline?.(); reportBackendMainPublisherLatency(plugin, null);
      return true;
    };
    const close = () => { if (end()) socket.close(); };
    const now = deps.now ?? (() => performance.now());
    let readyFrame = 0, readyAt = 0;
    const fail = (error: Error) => {
      if (closed) return;
      close();
      if (!ready) reject(error); else deps.onError?.(error);
    };
    socket.onerror = () => fail(new Error('Main contributor socket error'));
    socket.onclose = () => { if (end()) { const error = new Error('Main contributor socket closed'); if (!ready) reject(error); else deps.onError?.(error); } };
    socket.onmessage = event => {
      if (closed || ready) return;
      try {
        if (typeof event.data !== 'string') throw new Error('Invalid Main ready message');
        const value = JSON.parse(event.data) as BackendMainReady;
        if (value.type !== 'ready' || !BACKEND_MAIN_RATES.some(r => r === value.sampleRate) || value.channels !== 2 || value.format !== 's24le' || !Number.isSafeInteger(value.frame) || value.frame < 0) throw new Error('Invalid Main ready message');
        clearTimeout(timeout); rate = value.sampleRate; frame = value.frame + rate; ready = true; readyFrame = value.frame; readyAt = now();
        // Kapazität fest beim Aufbau: ein Restpaket plus der größte zulässige Block (100 ms, nach SRC) mit Reserve.
        const capacity = rate / 100 + Math.ceil(rate / 10) + 1024;
        pending = [new Float32Array(capacity), new Float32Array(capacity)];
        pcm = new Uint8Array(rate / 100 * 6);
        let clipCount = 0, overCount = 0;
        resolve({ close, getClipCount: () => clipCount, getOverCount: () => overCount, send(block) {
          if (closed) return;
          try {
            if (![44100, ...BACKEND_MAIN_RATES].includes(block.sampleRate)) throw new Error('Unsupported source sample rate');
            if (sourceRate && sourceRate !== block.sampleRate) throw new Error('Main source sample rate changed');
            if (!sourceRate && deps.timeline && Number.isFinite(block.timestamp)) {
              const start = deps.timeline.join({ session: ticket.session, sourceRate: block.sampleRate, rate, sourceFrame: Math.round(block.timestamp * block.sampleRate), readyFrame });
              frame = start.frame; leaveTimeline = start.leave;
            }
            sourceRate = block.sampleRate;
            if (!Number.isSafeInteger(block.frameCount) || block.frameCount <= 0 || block.frameCount > block.sampleRate / 10 || block.channels.length !== 2 || block.channels.some(channel => channel.length < block.frameCount)) throw new Error('Invalid Main audio block');
            if (sourceRate !== rate && !resampler) resampler = new BackendMainResampler(sourceRate, rate);
            // TODO 3.5: Versatz erstes Sample dieses Blocks → Main-Frame (gemessen gegen die geschätzte Serverposition).
            const resamplerDelayFrames = resampler ? BACKEND_MAIN_RESAMPLER_LOOKAHEAD_FRAMES * rate / sourceRate : 0;
            const pdcSource = deps.pluginLatencyFrames?.() ?? 0;
            reportBackendMainPublisherLatency(plugin, { sampleRate: rate, offsetFrames: frame + pendingLength - (readyFrame + (now() - readyAt) * rate / 1000), resamplerDelayFrames, pluginLatencyFrames: Number.isFinite(pdcSource) && pdcSource > 0 ? pdcSource * rate / sourceRate : 0 });
            const channels = resampler ? resampler.process(block.channels, block.frameCount) : block.channels;
            const outputFrames = resampler ? channels[0].length : block.frameCount;
            // Aggregate 10ms packets so small worklet blocks cannot exhaust the server segment limit.
            if (pendingStart > 0) { for (let c = 0; c < 2; c++) pending[c].copyWithin(0, pendingStart, pendingStart + pendingLength); pendingStart = 0; }
            if (pendingLength + outputFrames > pending[0].length) {
              // Nur bei unerwartet großer SRC-Ausgabe; im Normalbetrieb nie.
              const grown: [Float32Array, Float32Array] = [new Float32Array(pendingLength + outputFrames), new Float32Array(pendingLength + outputFrames)];
              for (let c = 0; c < 2; c++) grown[c].set(pending[c].subarray(0, pendingLength));
              pending = grown;
            }
            for (let i = 0; i < outputFrames; i++) for (let channel = 0; channel < 2; channel++) {
              const sample = channels[channel][i];
              if (!Number.isFinite(sample)) throw new Error('Non-finite Main audio sample');
              // TODO 3.1: Headroom bis ±4,0 (+12,04 dBFS); erst darüber wird begrenzt.
              const clamped = Math.max(-BACKEND_MAIN_HEADROOM_MAX, Math.min(BACKEND_MAIN_HEADROOM_MAX, sample));
              if (clamped !== sample) clipCount++;
              if (clamped > 1 || clamped < -1) overCount++;
              pending[channel][pendingLength + i] = clamped;
            }
            pendingLength += outputFrames;
            const packetFrames = rate / 100;
            while (pendingLength >= packetFrames) {
              // Pakete ohne Übersteuerung bleiben BMA1 (bitgleich zu bisher); sonst BMA2 mit −12,04 dB.
              let headroom = false;
              for (let i = 0; i < packetFrames && !headroom; i++) for (let channel = 0; channel < 2; channel++) {
                const v = pending[channel][pendingStart + i];
                if (v > 1 || v < -1) { headroom = true; break; }
              }
              const scale = headroom ? 8388608 / (1 << BACKEND_MAIN_HEADROOM_SHIFT) : 8388608;
              for (let i = 0; i < packetFrames; i++) for (let channel = 0; channel < 2; channel++) {
                const value = Math.max(-8388608, Math.min(8388607, Math.round(pending[channel][pendingStart + i] * scale)));
                const offset = i * 6 + channel * 3;
                pcm[offset] = value & 255; pcm[offset + 1] = (value >> 8) & 255; pcm[offset + 2] = (value >> 16) & 255;
              }
              const packet = encodeBackendMainInput(sequence, frame, pcm, headroom);
              if (socket.bufferedAmount + packet.byteLength > MAX_PENDING_BYTES) throw new Error('Main contributor backpressure');
              if (socket.readyState !== 1) throw new Error('Main contributor is not open');
              socket.send(packet); sequence++; frame += packetFrames;
              pendingStart += packetFrames; pendingLength -= packetFrames;
            }
          } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
        } });
      } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
    };
  });
}
