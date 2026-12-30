import { useEffect, useRef, useState } from 'react';
import { PrivateMonitorTransport } from '../core/audio/monitor/privateMonitorTransport';
import { webRTCManager } from '../utils/WebRTCManager';
import { audioEngine } from '../utils/audioEngine';
import { rtcConfig } from '../config/webrtc';
import { mainClickAlign, webRtcPlayoutDelayMs, type WebRtcPlayoutSample } from '../core/audio/live/followClickAlign';
export function usePrivateMonitor(input: { userId: string; ownerId: string; memberIds: string[] }) {
  const { userId, ownerId } = input;
  const [status, setStatus] = useState<'waiting' | 'receiving' | 'sending' | 'error'>('waiting');
  const controller = useRef<PrivateMonitorTransport | null>(null);
  const [streams, setStreams] = useState<ReadonlyMap<string, MediaStream>>(() => new Map());
  const members = [...new Set([...input.memberIds, userId])].sort().join('\n');
  const [connected, setConnected] = useState(false);
  // DJ: je Mitglied der Main ohne dessen eigene Plugins (die hört es schon direkt).
  // Mitglied: nur die eigenen, vom DJ übernommenen Plugins, für den Kopfhörer des DJ.
  useEffect(() => {
    if (!userId || !ownerId) return;
    const dj = userId === ownerId, taps = new Map<string, MediaStreamAudioDestinationNode>();
    const wanted = dj ? members.split('\n').filter(id => id && id !== userId) : [userId];
    const capture = () => {
      let added = false;
      for (const id of wanted) {
        if (taps.has(id)) continue;
        const tap = dj ? audioEngine.createMasterStreamDestination(id) : audioEngine.createOwnMainDestination();
        if (tap) { taps.set(id, tap); added = true; }
      }
      if (!added) return;
      if (dj) setStreams(new Map([...taps].map(([id, tap]) => [id, tap.stream])));
      else controller.current?.setPluginTrack(taps.get(userId)?.stream.getAudioTracks()[0] ?? null);
    };
    const initial = setTimeout(capture, 0);
    const timer = setInterval(capture, 1000);
    return () => {
      clearTimeout(initial); clearInterval(timer);
      if (dj) queueMicrotask(() => setStreams(new Map())); else controller.current?.setPluginTrack(null);
      for (const tap of taps.values()) {
        audioEngine.disconnectMasterStreamDestination(tap);
        for (const track of tap.stream.getTracks()) track.stop();
      }
    };
  }, [userId, ownerId, members]);
  useEffect(() => {
    const transport = new PrivateMonitorTransport({
      sendSignal: signal => webRTCManager.sendMonitorSignal(signal),
      subscribeSignals: listener => webRTCManager.addMonitorSignalListener(listener),
      getRtcConfiguration: () => rtcConfig,
      onAudioStream: stream => { void audioEngine.setPrivateMainMonitorStream(stream).then(() => { if (!stream) setConnected(false); setStatus(stream ? 'receiving' : 'waiting'); }).catch(() => setStatus('error')); },
      onPluginStream: (id, stream) => { void audioEngine.setPluginReturn(id, stream).catch(() => setStatus('error')); },
      onConnected: value => { setConnected(value); if (value) setStatus('receiving'); },
      onError: () => setStatus('error'),
    });
    controller.current = transport;
    return () => { controller.current = null; transport.dispose(); void audioEngine.setPrivateMainMonitorStream(null); };
  }, []);
  // TODO I1: gemessene WebRTC-Ausspielverzögerung für den Folger-Klick (1 s Takt, UI-Thread).
  useEffect(() => {
    if (status !== 'receiving' || userId === ownerId) return;
    let prev: WebRtcPlayoutSample | null = null, busy = false;
    const id = setInterval(() => {
      const t = controller.current; if (!t || busy) return; busy = true;
      void t.receiverPlayoutStats().then(sample => {
        if (!sample) return;
        const ms = webRtcPlayoutDelayMs(prev, sample); prev = sample;
        if (ms !== null) mainClickAlign.webrtc.report(ms, performance.now());
      }).catch(() => { /* Stats nicht verfügbar → bleibt „nicht angeglichen“ */ }).finally(() => { busy = false; });
    }, 1000);
    return () => { clearInterval(id); mainClickAlign.webrtc.reset(); };
  }, [status, userId, ownerId]);
  useEffect(() => {
    controller.current?.update({ userId, ownerId, streams, memberIds: members ? members.split('\n') : [] });
  }, [userId, ownerId, streams, members]);
  // Erst mit stehender Verbindung ist wirklich etwas zu hören.
  return userId === ownerId ? (streams.size > 0 ? 'sending' : 'waiting') : status === 'receiving' && !connected ? 'waiting' : status;
}
