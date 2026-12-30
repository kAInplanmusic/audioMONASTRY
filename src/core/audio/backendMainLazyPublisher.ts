import type { PluginAudioBlock } from '../../plugins/plugin_interface';
import type { BackendMainPublisher } from './backendMainPublisher';

/**
 * Höchstdauer einer Portion beim Abbau des Startpuffers. Bis zu 1 s Ton am Stück umzurechnen, blockierte den
 * Browser rund 150 ms. Der Main hat 1 s Vorlauf, die Verteilung verschiebt also keinen Ton.
 */
const DRAIN_SLICE_MS = 4;

/** Acquire a fresh server timeline when real source audio starts, rather than during a cold UI load. */
export function createBackendMainLazyPublisher(open: () => Promise<BackendMainPublisher>, onError: (error: Error) => void): BackendMainPublisher {
  let transport: BackendMainPublisher | null = null, opening = false, closed = false, seconds = 0;
  let pending: PluginAudioBlock[] = [];
  let openStartedAt = 0;
  let silentSeconds = 0;
  // TODO 3.1: Zähler über Wiederöffnungen (Stille-Ende, neue Zeitachse) hinweg kumulieren.
  let clipBase = 0, overBase = 0;
  let drainTimer: ReturnType<typeof setTimeout> | null = null;
  const stopDrain = () => { if (drainTimer !== null) clearTimeout(drainTimer); drainTimer = null; };
  const retire = (value: BackendMainPublisher) => { clipBase += value.getClipCount(); overBase += value.getOverCount(); value.close(); };
  const close = () => { if (!closed) { closed = true; stopDrain(); pending = []; if (transport) retire(transport); transport = null; } };
  const fail = (error: unknown) => { if (!closed) { close(); onError(error instanceof Error ? error : new Error(String(error))); } };
  /** Eine Portion des Startpuffers senden; der Rest folgt gleich danach oder mit dem nächsten Block. */
  const drain = () => {
    stopDrain();
    const until = performance.now() + DRAIN_SLICE_MS;
    let sent = 0;
    try {
      while (transport && sent < pending.length && (sent === 0 || performance.now() < until)) transport.send(pending[sent++]);
    } catch (error) { fail(error); return; }
    if (closed) return;
    pending.splice(0, sent);
    if (pending.length) drainTimer = setTimeout(drain, 0);
  };
  return {
    close,
    getClipCount() { return clipBase + (transport?.getClipCount() ?? 0); },
    getOverCount() { return overBase + (transport?.getOverCount() ?? 0); },
    send(block) {
      if (closed) return;
      const silent = !block.channels.some(channel => channel.some(sample => sample !== 0));
      if (transport) {
        silentSeconds = silent ? silentSeconds + block.frameCount / block.sampleRate : 0;
        if (silentSeconds >= 2) {
          stopDrain(); retire(transport); transport = null; opening = false; seconds = 0; pending = []; silentSeconds = 0;
          return;
        }
        if (pending.length) { pending.push(block); drain(); } else transport.send(block);
        return;
      }
      // Exact digital silence contributes nothing to a sum. Do not open an idle stream with an aging clock.
      if (!opening && silent) return;
      seconds += block.frameCount / block.sampleRate;
      if (!Number.isFinite(seconds) || seconds > 1) { fail(new Error(`Main source start queue exceeded 1000ms (open pending ${Math.round(performance.now() - openStartedAt)} ms)`)); return; }
      pending.push(block);
      if (opening) return;
      opening = true; openStartedAt = performance.now();
      void open().then(value => {
        if (closed) { value.close(); return; }
        transport = value;
        drain();
      }).catch(fail);
    }
  };
}