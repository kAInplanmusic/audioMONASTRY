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
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (userId !== ownerId) { queueMicrotask(() => setStream(null)); return; }
    let destination: MediaStreamAudioDestinationNode | null = null;
    const capture = () => {
      if (destination) return;
      destination = audioEngine.createMasterStreamDestination();
      if (destination) setStream(destination.stream);
    };
    const initial = setTimeout(capture, 0);
    const timer = setInterval(capture, 1000);
    return () => {
      clearTimeout(initial); clearInterval(timer); queueMicrotask(() => setStream(null));
      if (destination) {
        audioEngine.disconnectMasterStreamDestination(destination);
        for (const track of destination.stream.getTracks()) track.stop();
      }
    };
  }, [userId, ownerId]);
  useEffect(() => {
    const transport = new PrivateMonitorTransport({
      sendSignal: signal => webRTCManager.sendMonitorSignal(signal),
      subscribeSignals: listener => webRTCManager.addMonitorSignalListener(listener),
      getRtcConfiguration: () => rtcConfig,
      onAudioStream: stream => { void audioEngine.setPrivateMainMonitorStream(stream).then(() => { if (!stream) setConnected(false); setStatus(stream ? 'receiving' : 'waiting'); }).catch(() => setStatus('error')); },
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
  const members = [...new Set([...input.memberIds, userId])].sort().join('\n');
  useEffect(() => {
    controller.current?.update({ userId, ownerId, stream, memberIds: members ? members.split('\n') : [] });
  }, [userId, ownerId, stream, members]);
  // Erst mit stehender Verbindung ist wirklich etwas zu hören.
  return userId === ownerId ? (stream ? 'sending' : 'waiting') : status === 'receiving' && !connected ? 'waiting' : status;
}
