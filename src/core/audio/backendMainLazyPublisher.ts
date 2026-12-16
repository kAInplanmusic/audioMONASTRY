import type { PluginAudioBlock } from '../../plugins/plugin_interface';
import type { BackendMainPublisher } from './backendMainPublisher';

/** Acquire a fresh server timeline when real source audio starts, rather than during a cold UI load. */
export function createBackendMainLazyPublisher(open: () => Promise<BackendMainPublisher>, onError: (error: Error) => void): BackendMainPublisher {
  let transport: BackendMainPublisher | null = null, opening = false, closed = false, seconds = 0;
  let pending: PluginAudioBlock[] = [];
  let openStartedAt = 0;
  let silentSeconds = 0;
  // TODO 3.1: Zähler über Wiederöffnungen (Stille-Ende, neue Zeitachse) hinweg kumulieren.
  let clipBase = 0, overBase = 0;
  const retire = (value: BackendMainPublisher) => { clipBase += value.getClipCount(); overBase += value.getOverCount(); value.close(); };
  const close = () => { if (!closed) { closed = true; pending = []; if (transport) retire(transport); transport = null; } };
  const fail = (error: unknown) => { if (!closed) { close(); onError(error instanceof Error ? error : new Error(String(error))); } };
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
          retire(transport); transport = null; opening = false; seconds = 0; pending = []; silentSeconds = 0;
          return;
        }
        transport.send(block); return;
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
        const queue = pending; pending = [];
        try { for (const item of queue) { if (closed) break; value.send(item); } } catch (error) { fail(error); }
      }).catch(fail);
    }
  };
}