import type {ClubPlan} from '../../core/spatial/v2/clubPlanner';
import {SpatialMeterBridge} from '../../core/spatial/v2/meterBridge';
import {assignSpatialOutputChannels} from '../../core/spatial/v2/channelMapping';
import type {SpatialPcmShared} from '../../core/spatial/v2/spatialPcmTransport';
import {createSpatialMeterRing,PostRouterMeterReader,METER_SNAPSHOT_HZ,type PostRouterSnapshot} from '../../core/spatial/v2/postRouterMeter';
import type {HrirSet} from '../../core/spatial/v2/hrir/hrirSet';
import {addVerifiedModule} from '../../core/audio/workletIntegrity';
import {createVirtualSpatialOutputRing,VirtualSpatialOutputReader,VSO_BLOCK,
  type VirtualSpatialOutputConsumer} from '../../core/spatial/v2/virtualSpatialOutput';

/** Abholtakt des virtuellen Ausgangs (Ring fasst 64 Blöcke; 50 Hz reicht bis 192 kHz). */
const VSO_DRAIN_HZ=50;
interface VirtualOutputState{
  reader:VirtualSpatialOutputReader;timer:ReturnType<typeof setInterval>;
  consumers:Set<VirtualSpatialOutputConsumer>;subs:number;shared:boolean;
}
/**
 * Per-user local spatial monitor branch. Connect actual mono spatial stems to
 * input(channel). Does NOT attach to V2LiveSink's already-summed stereo output.
 * Caller owns user/monitor-source authorization and must route the correct
 * selected stems. No implicit connection to the global main or Visuals Out.
 */
export interface SpatialMonitorMeterPacket {type:'spatial-meter';channels:number;frameLength:number;peak:number[];rms:number[]}
export class LocalBinauralMonitor {
  readonly node:AudioWorkletNode;
  readonly channelCount:number;
  private disposed=false;
  private ready=false;
  private readonly attachedStems=new Map<number,AudioNode>();
  private headphoneDestination:AudioNode|null=null;
  private meterBridge:SpatialMeterBridge|null=null;
  private spatialBus:{source:AudioNode;splitter:ChannelSplitterNode}|null=null;
  private sharedPcmActive=false;
  private pendingSharedPcm:{resolve:()=>void;reject:(error:Error)=>void;timeout:ReturnType<typeof setTimeout>}|null=null;
  private meterReader:PostRouterMeterReader|null=null;
  private meterTimer:ReturnType<typeof setInterval>|null=null;
  private vso:VirtualOutputState|null=null;
  onMeter:((packet:SpatialMonitorMeterPacket)=>void)|null=null;
  onSnapshot:((snapshot:PostRouterSnapshot)=>void)|null=null;
  /** Rückmeldung eines angeschlossenen Geräts ersetzt die Pegel der internen Messung. */
  deviceMeter:((snapshot:PostRouterSnapshot)=>PostRouterSnapshot)|null=null;
  private constructor(node:AudioWorkletNode,channels:number){
    this.node=node;this.channelCount=channels;
  }
  static async create(ctx:AudioContext,plan:ClubPlan):Promise<LocalBinauralMonitor>{
    if(![12,16,24,32].includes(plan.satellites.length))throw new RangeError('Invalid channel count');
    const mappedPlan=assignSpatialOutputChannels(plan);
    await addVerifiedModule(ctx.audioWorklet,'/worklets/virtualBinauralMonitorProcessor.js');
    const node=new AudioWorkletNode(ctx,'virtual-binaural-monitor',{
      numberOfInputs:plan.satellites.length,numberOfOutputs:1,
      outputChannelCount:[2],channelCount:1,channelCountMode:'explicit'
    });
    const monitor=new LocalBinauralMonitor(node,plan.satellites.length);
    try{
      await new Promise<void>((resolve,reject)=>{
        const timeout=setTimeout(()=>reject(new Error('Binaural worklet readiness timeout')),3000);
        node.port.onmessage=(e:MessageEvent)=>{
          if(e.data?.type==='ready'&&e.data.channels===monitor.channelCount){
            clearTimeout(timeout);monitor.ready=true;
            node.port.onmessage=(msg:MessageEvent)=>{
              const data=msg.data;
              if(data?.type==='spatial-pcm-ready'&&monitor.pendingSharedPcm){
                const pending=monitor.pendingSharedPcm;monitor.pendingSharedPcm=null;
                clearTimeout(pending.timeout);monitor.sharedPcmActive=true;pending.resolve();
              }else if(data?.type==='spatial-pcm-error'&&monitor.pendingSharedPcm){
                const pending=monitor.pendingSharedPcm;monitor.pendingSharedPcm=null;
                clearTimeout(pending.timeout);pending.reject(new Error(String(data.reason)));
              }
              if(data?.type==='vso-frames'&&monitor.vso&&!monitor.vso.shared){
                const state=monitor.vso;
                try{state.reader.ingest(data,(b)=>{for(const c of state.consumers)c(b);});}catch{/* malformed packet */}
              }
              if(data?.type==='spatial-meter'&&data.channels===monitor.channelCount&&
                Array.isArray(data.peak)&&Array.isArray(data.rms)&&
                data.peak.length===monitor.channelCount&&data.rms.length===monitor.channelCount)
                {
                  const packet=data as SpatialMonitorMeterPacket;
                  if(monitor.meterBridge){
                    try{monitor.meterBridge.ingestAggregatedPCM(packet);}catch{/* reject malformed meter packet */}
                  }
                  monitor.onMeter?.(packet);
                }
            };
            resolve();
          }else if(e.data?.type==='error'){
            clearTimeout(timeout);reject(new Error(String(e.data.reason)));
          }
        };
        node.port.postMessage({type:'configure',plan:mappedPlan});
      });
      return monitor;
    }catch(e){monitor.dispose();throw e;}
  }
  /** Activate genuine PCM from the V2 source worklet, not from WebAudio inputs. */
  async attachSharedSpatialPcm(shared:SpatialPcmShared):Promise<void>{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    if(this.attachedStems.size||this.spatialBus)
      throw new Error('Disconnect WebAudio spatial inputs before attaching shared PCM');
    if(this.pendingSharedPcm||this.sharedPcmActive)
      throw new Error('Shared spatial PCM already attached or pending');
    if(shared.channels!==this.channelCount||shared.sampleRate!==this.node.context.sampleRate)
      throw new RangeError('Spatial PCM format mismatch');
    await new Promise<void>((resolve,reject)=>{
      const timeout=setTimeout(()=>{
        this.pendingSharedPcm=null;
        this.node.port.postMessage({type:'spatial-pcm-disable'});
        reject(new Error('Spatial PCM monitor readiness timeout'));
      },3000);
      this.pendingSharedPcm={resolve,reject,timeout};
      try{this.node.port.postMessage({type:'spatial-pcm-transport',shared});}
      catch(e){clearTimeout(timeout);this.pendingSharedPcm=null;reject(e instanceof Error?e:new Error(String(e)));}
    });
  }
  detachSharedSpatialPcm():void{
    if(this.pendingSharedPcm){
      const pending=this.pendingSharedPcm;this.pendingSharedPcm=null;
      clearTimeout(pending.timeout);pending.reject(new Error('Spatial PCM detached'));
    }
    this.sharedPcmActive=false;
    if(!this.disposed)this.node.port.postMessage({type:'spatial-pcm-disable'});
  }
  /** Connect a mono stem at canonical spatial output index. */
  connectStem(source:AudioNode,channel:number):void{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    if(!Number.isSafeInteger(channel)||channel<0||channel>=this.channelCount)
      throw new RangeError('Invalid spatial channel');
    if(source.context!==this.node.context)throw new Error('AudioContext mismatch');
    if(this.spatialBus||this.sharedPcmActive||this.pendingSharedPcm)throw new Error('Cannot mix shared PCM, multichannel bus and individual stems');
    const previous=this.attachedStems.get(channel);
    if(previous)try{previous.disconnect(this.node,0,channel);}catch{/* already detached */}
    source.connect(this.node,0,channel);
    this.attachedStems.set(channel,source);
  }
  /** Attach a real N-channel spatial AudioNode output (not stereo). */
  connectSpatialBus(source:AudioNode):void{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    if(source.context!==this.node.context)throw new Error('AudioContext mismatch');
    if(this.attachedStems.size||this.sharedPcmActive||this.pendingSharedPcm)throw new Error('Cannot mix shared PCM, multichannel bus and individual stems');
    this.disconnectSpatialBus();
    const splitter=this.node.context.createChannelSplitter(this.channelCount);
    try{
      source.connect(splitter);
      for(let i=0;i<this.channelCount;i++)splitter.connect(this.node,i,i);
      this.spatialBus={source,splitter};
    }catch(e){
      try{source.disconnect(splitter);}catch{/* no connection */}
      try{splitter.disconnect();}catch{/* no connection */}
      throw e;
    }
  }
  disconnectSpatialBus():void{
    if(!this.spatialBus)return;
    const {source,splitter}=this.spatialBus;
    this.spatialBus=null;
    try{source.disconnect(splitter);}catch{/* already detached */}
    try{splitter.disconnect();}catch{/* already detached */}
  }
  disconnectStem(channel:number):void{
    const source=this.attachedStems.get(channel);
    if(!source)return;
    try{source.disconnect(this.node,0,channel);}catch{/* already detached */}
    this.attachedStems.delete(channel);
  }
  connectHeadphones(destination:AudioNode):void{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    if(destination.context!==this.node.context)throw new Error('AudioContext mismatch');
    if(this.headphoneDestination===destination)return;
    if(this.headphoneDestination){
      try{this.node.disconnect(this.headphoneDestination);}catch{/* already detached */}
    }
    this.node.connect(destination);
    this.headphoneDestination=destination;
  }
  disconnectHeadphones():void{
    if(!this.headphoneDestination)return;
    try{this.node.disconnect(this.headphoneDestination);}catch{/* already detached */}
    this.headphoneDestination=null;
  }
  /** Bind to an isolated meter bridge, never the shared singleton across users.
   * Echte Post-Router-Messung: Worklet schreibt in einen vorbelegten Ring,
   * hier wird mit METER_SNAPSHOT_HZ gelesen. Ohne SharedArrayBuffer keine Messung.
   */
  attachMeterBridge(bridge:SpatialMeterBridge|null):void{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    if(bridge)bridge.configure(this.channelCount as 12|16|24|32,this.node.context.sampleRate);
    this.meterBridge=bridge;
    this.setMeteringEnabled(bridge!==null||this.onMeter!==null||this.onSnapshot!==null);
  }
  setMeteringEnabled(enabled:boolean):void{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    this.stopMeterPolling();
    if(enabled&&typeof SharedArrayBuffer!=='undefined'){
      const ring=createSpatialMeterRing(this.channelCount,this.node.context.sampleRate);
      const reader=new PostRouterMeterReader(ring);
      this.node.port.postMessage({type:'meter-ring',ring});
      this.meterReader=reader;
      this.meterTimer=setInterval(()=>this.pollMeter(),Math.round(1000/METER_SNAPSHOT_HZ));
    }else this.node.port.postMessage({type:'meter-ring',ring:null});
    this.node.port.postMessage({type:'meter-enabled',enabled});
  }
  /**
   * Interne VirtualSpatialOutput starten (idempotent): Satelliten + `subs`
   * Gerätekanäle, vorbelegter Ring (SAB, sonst Nachrichten-Abholung).
   * Virtuell – kein Hardwareausgang.
   */
  startVirtualOutput(subs:number):void{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    if(this.vso&&this.vso.subs===subs)return;
    this.stopVirtualOutput();
    const shared=typeof SharedArrayBuffer!=='undefined';
    const ring=createVirtualSpatialOutputRing(this.channelCount,subs,this.node.context.sampleRate,shared);
    const reader=new VirtualSpatialOutputReader(ring);
    const consumers=new Set<VirtualSpatialOutputConsumer>();
    this.node.port.postMessage({type:'vso-ring',ring});
    const timer=setInterval(()=>this.pollVirtualOutput(),Math.round(1000/VSO_DRAIN_HZ));
    this.vso={reader,timer,consumers,subs,shared};
  }
  stopVirtualOutput():void{
    const state=this.vso;if(!state)return;
    this.vso=null;
    clearInterval(state.timer);
    state.consumers.clear();
    if(!this.disposed)try{this.node.port.postMessage({type:'vso-ring',ring:null});}catch{/* port closed */}
  }
  get virtualOutput():{deviceChannels:number;subs:number;shared:boolean;droppedBlocks:number;blockFrames:number}|null{
    const s=this.vso;
    return s?{deviceChannels:s.reader.deviceChannels,subs:s.subs,shared:s.shared,
      droppedBlocks:s.reader.droppedBlocks,blockFrames:VSO_BLOCK}:null;
  }
  /** Abgriff: Verbraucher (Meter, Visualisierung, später Gerät/Export). Gibt Abmeldung zurück. */
  subscribeVirtualOutput(consumer:VirtualSpatialOutputConsumer):()=>void{
    const s=this.vso;if(!s)throw new Error('Virtual spatial output not running');
    s.consumers.add(consumer);
    return ()=>{s.consumers.delete(consumer);};
  }
  /** Mute/Solo-Gate und deviceMap-Routing (Busskanal → Gerätekanal, `null` = aus). */
  setVirtualOutputStatus(channelMap:readonly (number|null)[],gains:readonly number[]):void{
    if(this.disposed||!this.vso)return;
    this.node.port.postMessage({type:'vso-status',channelMap:[...channelMap],gains:[...gains]});
  }
  /** Ein Abholvorgang (auch für Tests). */
  pollVirtualOutput():number{
    const s=this.vso;if(!s||this.disposed)return 0;
    if(!s.shared){this.node.port.postMessage({type:'vso-pull',from:s.reader.position});return 0;}
    return s.reader.drain((b)=>{for(const c of s.consumers)c(b);});
  }
  /** Raumplan tauschen (gleiche Kanalzahl); Transport und Messring bleiben. */
  updatePlan(plan:ClubPlan):void{
    if(this.disposed||!this.ready)throw new Error('Binaural monitor unavailable');
    if(plan.satellites.length!==this.channelCount)throw new RangeError('Plan channel count differs');
    this.node.port.postMessage({type:'plan',plan:assignSpatialOutputChannels(plan)});
  }
  /** Status, den nur der Haupt-Thread kennt (Mute, nicht zugeordneter Ausgang). */
  setMeterChannelStatus(muted:readonly boolean[],unassigned:readonly boolean[]):void{
    if(this.disposed)return;
    this.node.port.postMessage({type:'meter-channel-status',muted:[...muted],unassigned:[...unassigned]});
  }
  /** Ein Lesevorgang (auch für Tests); Audio-Thread wartet nie darauf. */
  pollMeter():PostRouterSnapshot|null{
    const reader=this.meterReader;if(!reader)return null;
    const ctx=this.node.context;
    const own=reader.read(Number.isFinite(ctx.currentTime)?ctx.currentTime*ctx.sampleRate:null);
    if(!own)return null;
    const snap=this.deviceMeter?this.deviceMeter(own):own;
    if(this.meterBridge){try{this.meterBridge.ingestSnapshot(snap);}catch{/* format mismatch */}}
    this.onSnapshot?.(snap);
    this.onMeter?.({type:'spatial-meter',channels:this.channelCount,frameLength:snap.frameLength,
      peak:snap.channels.map(c=>c.peak),rms:snap.channels.map(c=>c.rms)});
    return snap;
  }
  private stopMeterPolling():void{
    if(this.meterTimer!==null)clearInterval(this.meterTimer);
    this.meterTimer=null;this.meterReader=null;
  }
  /** HRIR-Binaural an/aus (aus = bitgleicher Stereo-Bypass); Überblendung im Worklet. */
  setBinaural(enabled:boolean):void{
    if(this.disposed)return;
    this.node.port.postMessage({type:'binaural',enabled:enabled===true});
  }
  /** Eigene Kopfhörerlautstärke 0..1 (nur Binauralzweig, 10-ms-Rampe). */
  setHeadphoneVolume(gain:number):void{
    if(this.disposed||!Number.isFinite(gain))return;
    this.node.port.postMessage({type:'headphone-volume',gain:Math.max(0,Math.min(1,gain))});
  }
  /** Raumanteil 0..1: Entfernung, erste Reflexionen, kurzer Nachhall (0 = nur Direktschall). */
  setMonitorRoom(amount:number):void{
    if(this.disposed||!Number.isFinite(amount))return;
    this.node.port.postMessage({type:'monitor-room',amount:Math.max(0,Math.min(1,amount))});
  }
  /** Eigenes Kopfprofil, `null` = Standardkopf. */
  setHeadProfile(set:HrirSet|null):void{
    if(this.disposed)return;
    this.node.port.postMessage({type:'head-profile',set});
  }
  setHeadYaw(degrees:number):void{
    if(this.disposed||!Number.isFinite(degrees))throw new RangeError('Invalid head yaw');
    this.node.port.postMessage({type:'head-yaw',degrees});
  }
  dispose():void{
    if(this.disposed)return;
    this.detachSharedSpatialPcm();
    this.stopVirtualOutput();
    this.disposed=true;
    this.stopMeterPolling();
    this.meterBridge?.clear();
    this.meterBridge=null;
    this.onMeter=null;
    this.onSnapshot=null;
    this.disconnectSpatialBus();
    for(const channel of [...this.attachedStems.keys()])this.disconnectStem(channel);
    this.disconnectHeadphones();
    try{this.node.disconnect();}catch{/* already disconnected */}
    try{this.node.port.close();}catch{/* already closed */}
  }
}
