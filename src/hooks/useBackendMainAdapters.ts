import { createBackendMainLazyPublisher } from '../core/audio/backendMainLazyPublisher';
import { HANDOFF_ONLY, readPluginTransport } from '../core/session/pluginTransport';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { DESK_LINES, isDeskLine } from '../plugins/sourceChannels';
import { BACKEND_MAIN_ADAPTERS, BackendMainAdapter, type BackendMainPluginId, type BackendMainSourceId } from '../core/audio/backendMainAdapter';
import { openBackendMainPublisher } from '../core/audio/backendMainPublisher';
import { backendMainTimeline } from '../core/audio/backendMainTimeline';
import { trackBackendMainClipSource } from '../core/audio/backendMainClipStats';
import { audioEngine } from '../utils/audioEngine';
import { webRTCManager } from '../utils/WebRTCManager';

/** Normal App wiring: server-replicated modes/locks select only this actor's sources. */
export function useBackendMainAdapters(enabled: boolean, modes: Record<string, string | undefined>, locks: Record<string, { lockedBy?: string | null; active?: boolean }>) {
  const adapters = useRef<Map<BackendMainSourceId, BackendMainAdapter>>(new Map());
  const grants = useSyncExternalStore(webRTCManager.subscribeDelegations, webRTCManager.getDelegations);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const active = adapters.current;
    let sinkReady: Promise<boolean> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null, failures = 0;
    for (const id of [...Object.keys(BACKEND_MAIN_ADAPTERS) as BackendMainPluginId[], ...DESK_LINES]) {
      const fail = (error: unknown) => {
        sinkReady = null; adapter.suspend(); console.error(`[backend-main:${id}]`, error);
        // Nach einem Hänger (Gerät kurz blockiert) wieder anmelden: 2, 4, 8 … 60 s. Vorher fehlte
        // die Quelle im Hauptmix, bis jemand das Plugin aus- und einschaltete.
        if (retryTimer) return;
        retryTimer = setTimeout(() => { retryTimer = null; for (const a of active.values()) a.allowRestart(); setRetry((n) => n + 1); }, Math.min(60_000, 2000 * 2 ** failures++));
      };
      const adapter = new BackendMainAdapter(id, {
        openTransport: async plugin => {
          sinkReady ??= audioEngine.connectV2LiveOutput();
          if (!await sinkReady) throw new Error('Backend Main requires the live V2 source renderer');
          const publisher = createBackendMainLazyPublisher(() => openBackendMainPublisher({
            origin: location.href,
            timeline: backendMainTimeline,
            requestTicket: target => webRTCManager.requestBackendMainTicket('contributor', target, webRTCManager.delegationProof(target)),
            createSocket: url => webRTCManager.createBackendMainSocket(url),
            onError: fail,
          }, plugin), error => fail(error));
          // TODO 3.1: Clip-/Headroom-Zähler je Quelle für perforMONK.
          const release = trackBackendMainClipSource(plugin, publisher);
          return { send: block => publisher.send(block), getClipCount: () => publisher.getClipCount(), getOverCount: () => publisher.getOverCount(),
            close: () => { publisher.close(); release(); } };
        },
        openTap: (channel, callback) => {
          audioEngine.setBackendMainSourceAuthority(channel, true);
          let lastPlay = readPluginTransport(id).at;
          let stopTap: () => void;
          try { stopTap = audioEngine.v2LiveSink.subscribeBackendMainSource(channel, callback, fail); }
          catch (error) { audioEngine.setBackendMainSourceAuthority(channel, false); throw error; }
          // Titel startet das Pult selbst; ▶/■ gibt es nur für Plugins.
          const timer = isDeskLine(id) ? undefined : setInterval(() => {
            const transport = readPluginTransport(id);
            if (transport.at > lastPlay) {
              lastPlay = transport.at;
              if (!transport.playing) audioEngine.v2LiveSink.stopSample(channel);
              else if (!HANDOFF_ONLY.has(id)) audioEngine.triggerEvent(channel, .9);
            }
          }, 100);
          return () => { clearInterval(timer); try { stopTap(); } finally { audioEngine.setBackendMainSourceAuthority(channel, false); } };
        },
        onError: fail,
      });
      adapters.current.set(id, adapter);
    }
    return () => { if (retryTimer) clearTimeout(retryTimer); for (const adapter of active.values()) adapter.dispose(); active.clear(); };
  }, [enabled]);
  useEffect(() => {
    const holder = locks.mixer?.active ? locks.mixer.lockedBy ?? null : null;
    for (const [id, adapter] of adapters.current) {
      const mode = modes[id];
      // Die Pultkanäle und jeden Drop liefert nur der Mixer-Halter (Server: `deskContributor`).
      if (isDeskLine(id) || (id === 'drop' && (mode === 'PRO' || mode === 'AUTO_AI'))) {
        adapter.updateAuthority({ mode: 'PRO', userId: webRTCManager.userId, holderId: holder, delegation: null });
        continue;
      }
      adapter.updateAuthority({ mode: mode === 'PRO' || mode === 'AUTO_AI' ? mode : 'OFF',
        userId: webRTCManager.userId, holderId: locks[id]?.active ? locks[id].lockedBy ?? null : null,
        delegation: grants[id] ?? null });
    }
  }, [enabled, modes, locks, grants, retry]);
}
