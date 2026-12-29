import { useEffect, useRef, useState } from 'react';
import { Radio, Volume2 } from 'lucide-react';
import { webRTCManager } from '../utils/WebRTCManager';
import { BackendMainPlayback, connectBackendMain } from '../core/transport/backendMainClient';
import type { SpeakerStatus } from '../core/transport/speakerOutput';
import { createReconnector } from '../core/transport/reconnector';

/** Dedicated PA output: server-rendered FLAC; Socket.IO retains endpoint membership only. */
export const MasterOutPage = () => {
  const [state, setState] = useState<'connecting'|'waiting'|'live'|'error'>('connecting');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [format, setFormat] = useState({sampleRate:0,channels:0});
  const [activated, setActivated] = useState(false);
  const [codec, setCodec] = useState('FLAC');
  const activeRef = useRef(false);
  const rateRef = useRef(0);
  const [speaker, setSpeaker] = useState<SpeakerStatus | null>(null);
  const [convertedRate, setConvertedRate] = useState<number | null>(null);
  const [playback] = useState(() => ({ current: new BackendMainPlayback(undefined, setSpeaker) }));
  useEffect(() => webRTCManager.onOutputBusy(() => setBusy(true)), []);
  useEffect(() => {webRTCManager.sendEndpointReport({state,sampleRate:format.sampleRate,channels:format.channels,...(speaker?{outputs:speaker.outputs,notice:speaker.notice}:{})});}, [state,format,speaker]);
  useEffect(() => {
    const player=playback.current;
    let cancelled=false, current:{socket:WebSocket|null;failed:boolean}|null=null;
    // Bricht die Verbindung ab (z. B. Neustart des Mixers), verbindet die PA-Seite selbst neu.
    const connect=async()=>{
      if(cancelled||current)return;
      const link:{socket:WebSocket|null;failed:boolean}={socket:null,failed:false};current=link;
      const live=()=>!cancelled&&!link.failed;
      const fail=(cause:Error)=>{if(!live())return;link.failed=true;current=null;setError(cause.message);setState('error');link.socket?.close();player.reset();reconnect.lost();};
      try {
        const ticket=await webRTCManager.requestBackendMainTicket('pa');
        if(!live())return;
        link.socket=connectBackendMain(ticket,{
          ready: info=>{if(!live())return;reconnect.connected();rateRef.current=info.sampleRate;setFormat({sampleRate:info.sampleRate,channels:info.channels});setError('');setState('waiting');if(activeRef.current)void player.activate(info.sampleRate).catch(fail);},
          chunk:async(meta,flac)=>{setCodec(meta.format==='s24le'?'PCM':'FLAC');if(!activeRef.current||!live())return;const played=await player.play(meta,flac);if(played&&live())setState('live');},
          speaker:message=>{if(live())player.speaker(message);},
          error:fail,
        }, url=>webRTCManager.createBackendMainSocket(url));
        link.socket.onclose=()=>fail(new Error('Backend Main connection closed'));
      }catch(cause){fail(cause instanceof Error?cause:new Error(String(cause)));}
    };
    const reconnect=createReconnector(()=>void connect());
    const progressTimer=setInterval(()=>{const report=player.progress(),socket=current?.socket;if(!cancelled&&report&&socket?.readyState===WebSocket.OPEN&&socket.bufferedAmount<1024)socket.send(JSON.stringify(report));},100);
    webRTCManager.onSessionUpdate=info=>{if(info.joined)reconnect.now();};
    return()=>{clearInterval(progressTimer);cancelled=true;reconnect.stop();webRTCManager.onSessionUpdate=()=>{};current?.socket?.close();void player.close();};
  }, [playback]);
  const activate=async()=>{
    activeRef.current=true;setActivated(true);
    if(rateRef.current){try{await playback.current.activate(rateRef.current);setConvertedRate(playback.current.convertedRate);}catch(cause){setError(String(cause));setState('error');}}
  };
  return <main className="fixed inset-0 bg-black text-white flex flex-col items-center justify-center gap-6">
    {busy&&<div role="alert" data-testid="output-busy">Der Main-Ausgang Audio ist schon auf einem anderen Gerät geöffnet.</div>}
    <div className="flex items-center gap-3"><Radio/><h1>MASTER OUT</h1></div>
    <p>{state==='connecting'?'Verbinde mit Studio …':state==='waiting'?'Backend-Main verbunden — Audio aktivieren':state==='live'?'Backend-Main aktiv':'Ausgabe gestoppt'}</p>
    {format.sampleRate>0&&<p>{format.sampleRate/1000} kHz · {format.channels} Kanäle · {codec} 24 Bit</p>}
    {convertedRate!==null&&<p data-testid="output-resampled">Das Gerät läuft mit {convertedRate/1000} kHz: der Ton wird umgerechnet.</p>}
    {speaker?.on&&<p data-testid="speaker-status">Lautsprecher-Ausgang (dspMONK): {speaker.configured} Kanäle{speaker.latencyMs>0?` · ${speaker.latencyMs} ms Verzögerung (linearphasig)`:''}</p>}
    {speaker?.notice&&<p role="alert">{speaker.notice}</p>}
    {!activated&&<button onClick={()=>void activate()} className="px-6 py-3 rounded bg-cyan-700"><Volume2/>Main-Ausgabe aktivieren</button>}
    {error&&<p role="alert">{error}</p>}
    {state==='error'&&<p>Verbindet automatisch neu …</p>}
  </main>;
};
