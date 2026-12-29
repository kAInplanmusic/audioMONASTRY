import {useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {audioEngine} from '../../utils/audioEngine';
import {roomMonitorPlan,roomMonitorStatusKey,type RoomMonitorPlan} from '../../core/spatial/v2/roomMonitorPlan';
import {DEFAULT_ROOM_SETUP,type SpatialRoomSetup} from '../../core/spatial/v2/roomSetup';
import {LocalV2SpatialMonitorController} from '../../audio/spatial/localV2SpatialMonitorController';
import {spatialMeterBridge} from '../../core/spatial/v2/meterBridge';
import {getBinauralMonitorSettings,subscribeBinauralMonitorSettings} from '../../audio/spatial/binauralMonitorSettings';
import {failHeadphoneOutput,getHeadphoneSelection,setActiveHeadphoneOutput,subscribeHeadphoneSelection} from '../../audio/spatial/headphoneDeviceSelection';
import {monkInterface} from '../../audio/spatial/monkInterface';
import {spatialRecorder} from '../../audio/spatial/spatialRecorder';
import {SpatialDemoFollower} from '../../audio/spatial/spatialDemoFollower';
import {DEMO_SECTION} from '../../core/spatial/v2/demoMotion';
import {localToServerMs} from '../../core/audio/live/sharedTransportClock';
import {masterClock} from '../../core/clock/MonastryMasterClock';
import {readPluginSettings,subscribeSpatialSettings} from '../../utils/pluginSettings';
import {spatialDevicePlayback} from '../../audio/spatial/spatialDevicePlayback';
import {virtualSpatialOutputLabel,virtualSpatialOutputLayout} from '../../core/spatial/v2/virtualSpatialOutput';

type SpatialObject={x:number;y:number;on:boolean};
type Props={active:boolean;positions:Record<string,SpatialObject>;room?:SpatialRoomSetup};

/** Monitor-Plan aus dem Session-Raum; ungültiger Raum ⇒ Standardraum (nie ein eigener Fixplan). */
function monitorPlanForRoom(room:SpatialRoomSetup|undefined):RoomMonitorPlan{
  return roomMonitorPlan(room??DEFAULT_ROOM_SETUP)??roomMonitorPlan(DEFAULT_ROOM_SETUP)!;
}

/**
 * Purely local monitor routing. The OS/browser owns the output device.
 * Spatial sources active => binaural stereo; otherwise existing dry stereo.
 * Optional (TODO 5.2/G7): the user's private headphone device (in-memory
 * selection) receives only the binaural monitor via its own audio element;
 * the shared AudioContext output, Main monitor and MAIN stay unchanged.
 * Gewählte Soundkarte „MONK Interface“ (TODO 5.3): läuft auch ohne aktives
 * spatialMONK, alle Quellen stehen dann mittig (vorderer Lautsprecher).
 */
export function SpatialAutoMonitor({active,positions,room}:Props){
  const [mode,setMode]=useState<'stereo'|'binaural'|'starting'>('stereo');
  const [vsoLabel,setVsoLabel]=useState<string|null>(null);
  const [vsoChannels,setVsoChannels]=useState<string>('');
  const monkWanted=useSyncExternalStore(monkInterface.subscribe,monkInterface.isWanted);
  const run=active||monkWanted;
  const activeRef=useRef(active);
  useEffect(()=>{activeRef.current=active;},[active]);
  const positionsRef=useRef(positions);
  useEffect(()=>{positionsRef.current=positions;},[positions]);
  const roomRef=useRef(room);
  useEffect(()=>{roomRef.current=room;},[room]);
  useEffect(()=>{
    let cancelled=false;
    let starting=false;
    let attempt=0;
    let previousPositions='';
    let currentContext:AudioContext|null=null;
    let currentRevision=-1;
    let retryAfter=0;
    let planKey='';
    let statusKey='';
    let planCount=0;
    let currentDevice:string|null=null;
    const controller=new LocalV2SpatialMonitorController(audioEngine.v2LiveSink,spatialMeterBridge);
    // TODO 5.2: privater HRIR-Binaural-Schalter (bleibt über Neuaufbau erhalten).
    controller.setBinaural(getBinauralMonitorSettings());
    const unsubscribeBinaural=subscribeBinauralMonitorSettings((s)=>controller.setBinaural(s));
    const demo=new SpatialDemoFollower();
    const readDemo=()=>activeRef.current?readPluginSettings('spatial',{section:DEMO_SECTION}):null;
    const pushDemo=(sink:typeof audioEngine.v2LiveSink,ctx:AudioContext)=>demo.update(sink,readDemo(),
      roomRef.current??DEFAULT_ROOM_SETUP,ctx.currentTime,localToServerMs(performance.now(),masterClock.getServerOffsetMs()),
      readPluginSettings<{recordedPaths?:unknown}>('spatial')?.recordedPaths);
    const pushPositions=(sink:typeof audioEngine.v2LiveSink)=>{
      const r=roomRef.current??DEFAULT_ROOM_SETUP;
      const hw=r.widthM/2,hd=r.depthM/2;
      for(const [track,pos] of Object.entries(positionsRef.current)){
        const on=pos.on&&activeRef.current;
        if(/^channel[1-8]$/.test(track))
          sink.setSpatialTrackPosition(track as import('../../core/audio/V2StudioGraph').V2Channel,
            (on?demo.fixedPosition(track,r):null)??{x:on?pos.x*hw:0,y:on?pos.y*hd:0});
      }
    };
    const pushStatus=(p:RoomMonitorPlan)=>{
      const k=roomMonitorStatusKey(p);
      if(k===statusKey)return;
      statusKey=k;
      controller.applyChannelStatus(p);
    };
    const supported=()=>typeof SharedArrayBuffer!=='undefined'&&
      typeof crossOriginIsolated!=='undefined'&&crossOriginIsolated;
    const detachOutputs=()=>{monkInterface.detach();spatialRecorder.detach();spatialDevicePlayback.detach();};
    const reconcile=async()=>{
      const sink=audioEngine.v2LiveSink;
      const ctx=sink.getAudioContext();
      const ready=run&&supported()&&sink.isConnected&&!!ctx&&ctx.state==='running';
      if(!ready){
        // Cancel even a pending async start before it can install a wet path.
        if(starting||controller.isActive||currentContext){++attempt;detachOutputs();controller.stop();}
        setActiveHeadphoneOutput(null);
        currentContext=null;
        currentRevision=-1;
        if(!cancelled)setMode('stereo');
        return;
      }
      const wanted=monitorPlanForRoom(roomRef.current);
      const wantedDevice=getHeadphoneSelection().selectedId;
      if(controller.isActive&&currentContext===ctx&&currentRevision===sink.getSpatialSinkRevision()&&
        wanted.count===planCount&&wantedDevice===currentDevice){
        if(wanted.key!==planKey){
          // Gleiche Kanalzahl: Plan per Nachricht tauschen (vorbelegte Puffer, kein Neuaufbau).
          if(controller.updatePlan(wanted.plan))planKey=wanted.key;
          previousPositions='';
        }
        pushStatus(wanted);
        monkInterface.updatePlan(wanted);
        spatialDevicePlayback.updateRoom(roomRef.current??DEFAULT_ROOM_SETUP);
        if(pushDemo(sink,ctx))previousPositions='';
        const positionsKey=JSON.stringify([activeRef.current,positionsRef.current,roomRef.current?.widthM,roomRef.current?.depthM]);
        if(positionsKey!==previousPositions){
          previousPositions=positionsKey;
          pushPositions(sink);
        }
        return;
      }
      if(starting||Date.now()<retryAfter)return;
      starting=true;
      const thisAttempt=++attempt;
      const revision=sink.getSpatialSinkRevision();
      // Nur die Satellitenzahl ist neu: der laufende Monitor blendet kurz über, statt abzubauen.
      const inPlace=controller.isActive&&currentContext===ctx&&currentRevision===revision&&wantedDevice===currentDevice;
      if(!cancelled&&!inPlace)setMode('starting');
      try{
        // Transport/Ring sind kanalgebunden. Geräte-/Kontextwechsel: vorherigen Aufbau
        // (inkl. Audio-Element) restlos abbauen.
        detachOutputs();
        let started:{fallbackError?:string}={};
        if(inPlace)await controller.switchPlan(wanted.plan);
        else{
          if(controller.isActive)controller.stop();
          started=await controller.startPreferred(wanted.plan,wantedDevice);
        }
        if(cancelled||thisAttempt!==attempt||sink.getAudioContext()!==ctx||sink.getSpatialSinkRevision()!==revision){
          if(thisAttempt===attempt){controller.stop();setActiveHeadphoneOutput(null);}
          return;
        }
        if(started.fallbackError)failHeadphoneOutput(started.fallbackError);
        currentDevice=started.fallbackError?null:wantedDevice;
        setActiveHeadphoneOutput(controller.outputDeviceId);
        currentContext=ctx;
        currentRevision=revision;
        planKey=wanted.key;planCount=wanted.count;statusKey='';
        pushStatus(wanted);
        previousPositions=JSON.stringify([activeRef.current,positionsRef.current,roomRef.current?.widthM,roomRef.current?.depthM]);
        demo.reset();
        pushDemo(sink,ctx);
        pushPositions(sink);
        retryAfter=0;
        monkInterface.attach(controller,wanted,ctx.sampleRate);
        spatialRecorder.attach(controller,ctx.sampleRate);
        spatialDevicePlayback.attach(controller,ctx.sampleRate);
        const vso=controller.virtualOutput;
        setVsoLabel(vso?virtualSpatialOutputLabel(vso.deviceChannels-vso.subs,vso.subs):null);
        setVsoChannels(vso?virtualSpatialOutputLayout(vso.deviceChannels-vso.subs,vso.subs)
          .map((c)=>`${c.device+1}=${c.label}`).join(' '):'');
        setMode('binaural');
      }catch{
        if(thisAttempt!==attempt)return;
        retryAfter=Date.now()+5000;
        controller.stop();
        setActiveHeadphoneOutput(null);
        currentContext=null;
        currentRevision=-1;
        if(!cancelled)setMode('stereo');
      }finally{starting=false;}
    };
    void reconcile();
    // AudioContext and sink lifecycle are owned by the engine, not the rack.
    // Polling is only a compatibility fallback until the sink exposes lifecycle events.
    const timer=window.setInterval(()=>{void reconcile();},1000);
    let demoSeen=JSON.stringify(readDemo());
    const unsubscribeDemo=subscribeSpatialSettings(()=>{
      const next=JSON.stringify(readDemo());
      if(next===demoSeen)return;
      demoSeen=next;
      void reconcile();
    });
    const unsubscribeDevice=subscribeHeadphoneSelection(()=>{void reconcile();});
    return ()=>{
      cancelled=true;
      unsubscribeBinaural();
      unsubscribeDevice();
      unsubscribeDemo();
      setActiveHeadphoneOutput(null);
      window.clearInterval(timer);
      ++attempt;
      detachOutputs();
      controller.stop();
    };
  },[run]);
  return <p className="am-hint" role="status" aria-live="polite" data-testid="spatial-auto-monitor">
    User Monitor: {mode==='binaural'?'Binaural 2.0':mode==='starting'?'Spatial wird verbunden':'Stereo 2.0'}
    {mode==='binaural'&&vsoLabel?<span data-testid="spatial-virtual-output" data-simulated="true" title={`Gerätekanäle (simuliert): ${vsoChannels}`}> · {vsoLabel}</span>:null}
  </p>;
}
