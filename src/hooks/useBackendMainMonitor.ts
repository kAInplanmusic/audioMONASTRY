import { useEffect, useRef, useState } from 'react';
import { BackendMainPlayback, connectBackendMain } from '../core/transport/backendMainClient';
import { createReconnector } from '../core/transport/reconnector';
import { recordBackendMainGaps } from '../core/audio/backendMainGapStats';
import { recordBackendMainLeads } from '../core/audio/backendMainLatency';
import { webRTCManager } from '../utils/WebRTCManager';
import { masterClock } from '../core/clock/MonastryMasterClock';

export type BackendMonitorStatus = 'off' | 'connecting' | 'playing' | 'error';

/** R16 §P2: who is allowed to hear the finished backend Main over the monitor path. */
export function shouldUseBackendMainMonitor(input: {
  userId: string; mixerHolder: string; masterHolder: string; routing: 'main' | 'plugins' | 'cue';
}): boolean {
  const holdsMixer = !!input.mixerHolder && input.userId === input.mixerHolder;
  const holdsMaster = !!input.masterHolder && input.userId === input.masterHolder;
  return input.routing === 'main' && (holdsMixer || holdsMaster);
}

/**
 * Listens to the finished backend Main (mastering included). There is deliberately no
 * local fallback: if the ticket is refused or the stream breaks, the status is 'error',
 * the caller shows it and the hook reconnects on its own.
 */
export function useBackendMainMonitor(enabled: boolean): { status: BackendMonitorStatus; error: string } {
  const [status, setStatus] = useState<BackendMonitorStatus>('off');
  const [error, setError] = useState('');
  const playbackRef = useRef<BackendMainPlayback | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const playback = new BackendMainPlayback(() => masterClock.getServerOffsetMs());
    playbackRef.current = playback;
    let current: { socket: WebSocket | null; failed: boolean } | null = null;
    const connect = async (): Promise<void> => {
      if (cancelled || current) return;
      const link: { socket: WebSocket | null; failed: boolean } = { socket: null, failed: false };
      current = link;
      setStatus('connecting');
      const live = (): boolean => !cancelled && !link.failed;
      const fail = (cause: unknown, fallback: string): void => {
        if (!live()) return;
        link.failed = true; current = null;
        setError(cause instanceof Error ? cause.message : fallback); setStatus('error');
        try { link.socket?.close(); } catch { /* already closed */ }
        playback.reset(); reconnect.lost();
      };
      try {
        const ticket = await webRTCManager.requestBackendMainTicket('monitor');
        if (!live()) return;
        link.socket = connectBackendMain(ticket, {
          ready: async (format) => {
            if (!live()) return;
            reconnect.connected();
            try { await playback.activate(format.sampleRate); if (live()) { setError(''); setStatus('playing'); } }
            catch (err) { fail(err, 'Main monitor failed'); }
          },
          chunk: async (metadata, payload) => { if (!live()) return; recordBackendMainGaps(metadata); recordBackendMainLeads(metadata); await playback.play(metadata, payload); },
          error: (err) => fail(err, 'Main monitor failed'),
        }, url => new WebSocket(url));
        link.socket.onclose = () => fail(new Error('Backend Main connection closed'), '');
      } catch (err) { fail(err, 'Main monitor access denied'); }
    };
    const reconnect = createReconnector(() => { void connect(); });
    void connect();
    return () => {
      cancelled = true; reconnect.stop();
      try { current?.socket?.close(); } catch { /* already closed */ }
      void playback.close();
      playbackRef.current = null;
    };
  }, [enabled]);

  return { status: enabled ? status : 'off', error };
}
