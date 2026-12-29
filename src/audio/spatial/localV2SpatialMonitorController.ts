import type {V2LiveSink} from '../../core/audio/backends/V2LiveSink';
import type {ClubPlan} from '../../core/spatial/v2/clubPlanner';
import {LocalBinauralMonitor} from './localBinauralMonitor';
import {connectLocalV2SpatialPcm} from './connectLocalV2SpatialPcm';
import {SpatialMeterBridge} from '../../core/spatial/v2/meterBridge';
import {hrirSetFromSofa,type SofaSource} from '../../core/spatial/v2/hrir/sofaHrirSet';
import {LocalHeadphoneDevice} from './localHeadphoneDevice';
import {resolveRoomOutputRouting} from '../../core/spatial/v2/outputAdapter';
import type {PostRouterSnapshot} from '../../core/spatial/v2/postRouterMeter';
import {virtualOutputRouting,type VirtualSpatialOutputConsumer} from '../../core/spatial/v2/virtualSpatialOutput';

/** Blende beim Wechsel der Satellitenzahl. */
const SWITCH_FADE_S=0.015;

/** Local browser-only monitor coordinator. Each user/browser must create its own instance.
 * Does not authorize remote user streams, select a hardware device or replace the shared MAIN.
 */
export class LocalV2SpatialMonitorController {
  private monitor:LocalBinauralMonitor|null=null;
  private silence:GainNode|null=null;
  private context:AudioContext|null=null;
  private generation=0;
  private active=false;
  private device:LocalHeadphoneDevice|null=null;
  private fade:GainNode|null=null;
  private deviceId:string|null=null;
  private binaural={enabled:false,volume:0.8,yaw:0,room:0,head:null as SofaSource|null};
  readonly meter:SpatialMeterBridge;
  /** `meter` ist pro Browser; die Visualisierung abonniert dieselbe Instanz. */
  constructor(private readonly sink:V2LiveSink,meter:SpatialMeterBridge=new SpatialMeterBridge()){this.meter=meter;}

  get isActive():boolean{return this.active;}
  /** Activate only on an already-connected V2 sink. Use the same AudioContext. */
  async start(plan:ClubPlan,destination?:AudioNode):Promise<void>{
    const generation=++this.generation;
    this.stopInternal();
    const ctx=this.sink.getAudioContext();
    if(!ctx||!this.sink.isConnected)throw new Error('Connect V2 sink before spatial monitor');
    const target=destination??ctx.destination;
    if(target.context!==ctx)throw new Error('Headphone destination AudioContext mismatch');
    const monitor=await LocalBinauralMonitor.create(ctx,plan);
    try{
      if(generation!==this.generation||this.sink.getAudioContext()!==ctx)
        throw new Error('Spatial monitor activation superseded');
      await connectLocalV2SpatialPcm(this.sink,monitor,plan,ctx.sampleRate);
      if(generation!==this.generation||this.sink.getAudioContext()!==ctx)
        throw new Error('Spatial monitor source replaced during activation');
      // Keep source worklet graph pulled while suppressing its audible stereo dry path.
      const silence=ctx.createGain();
      silence.gain.value=0;
      silence.connect(ctx.destination);
      if(!this.sink.setLocalMonitorInsert(silence)){
        silence.disconnect();
        throw new Error('Cannot suppress dry V2 monitor; refusing double audio');
      }
      this.silence=silence;
      this.context=ctx;
      this.monitor=monitor;
      try{
        monitor.connectHeadphones(target);
        this.applySettings(monitor,ctx);
        this.attachOutputs(monitor,plan);
      }catch(e){
        this.stopInternal();
        throw e;
      }
      this.active=true;
    }catch(e){
      monitor.dispose();
      if(generation===this.generation)this.sink.detachSpatialPcmTransport();
      throw e;
    }
  }

  private applySettings(monitor:LocalBinauralMonitor,ctx:AudioContext):void{
    monitor.setHeadYaw(this.binaural.yaw);
    monitor.setHeadphoneVolume(this.binaural.volume);
    monitor.setMonitorRoom(this.binaural.room);
    if(this.binaural.head)monitor.setHeadProfile(hrirSetFromSofa(this.binaural.head,ctx.sampleRate));
    monitor.setBinaural(this.binaural.enabled);
  }
  private attachOutputs(monitor:LocalBinauralMonitor,plan:ClubPlan):void{
    monitor.attachMeterBridge(this.meter);
    // Standardausgang: interne VirtualSpatialOutput (Satelliten + Subs des Raumplans).
    monitor.startVirtualOutput(plan.subwoofers.length);
  }

  /**
   * Andere Satellitenzahl im laufenden Betrieb: der neue Monitor entsteht, während der alte noch
   * spielt; getauscht wird in einer kurzen Blende (SWITCH_FADE_S). Der trockene Stereo-Weg bleibt
   * dabei stumm, Gerät und Einstellungen bleiben. Scheitert der Wechsel, ruft der Aufrufer `stop()`.
   */
  async switchPlan(plan:ClubPlan):Promise<void>{
    const old=this.monitor,ctx=this.context;
    if(!this.active||!old||!ctx||this.sink.getAudioContext()!==ctx)throw new Error('Spatial monitor inactive');
    const generation=++this.generation;
    const check=()=>{
      if(generation!==this.generation||this.sink.getAudioContext()!==ctx)throw new Error('Spatial monitor switch superseded');
    };
    const target=this.device?.destination??ctx.destination;
    const next=await LocalBinauralMonitor.create(ctx,plan);
    try{
      check();
      this.applySettings(next,ctx);
      this.fadeThrough(old,target,1,0,0);
      await new Promise<void>((resolve)=>{setTimeout(resolve,SWITCH_FADE_S*1000+10);});
      check();
      await connectLocalV2SpatialPcm(this.sink,next,plan,ctx.sampleRate);
      check();
      old.disconnectHeadphones();
      old.dispose();
      this.monitor=next;
      this.attachOutputs(next,plan);
      this.fadeThrough(next,target,0,1,0.005);
    }catch(e){
      if(this.monitor!==next)next.dispose();
      if(generation===this.generation)this.stop();
      throw e;
    }
  }
  /** Monitor über einen eigenen Regler ans Ziel legen und linear blenden. */
  private fadeThrough(monitor:LocalBinauralMonitor,target:AudioNode,from:number,to:number,delayS:number):void{
    const ctx=target.context,fade=ctx.createGain();
    const t=ctx.currentTime+delayS;
    fade.gain.setValueAtTime(from,ctx.currentTime);
    fade.gain.setValueAtTime(from,t);
    fade.gain.linearRampToValueAtTime(to,t+SWITCH_FADE_S);
    fade.connect(target);
    monitor.connectHeadphones(fade);
    try{this.fade?.disconnect();}catch{/* already disconnected */}
    this.fade=fade;
  }

  /** Select a real output device without redirecting the shared AudioContext.
   * Requires a browser user gesture for autoplay permission.
   */
  async startOnDevice(plan:ClubPlan,deviceId:string):Promise<void>{
    const ctx=this.sink.getAudioContext();
    if(!ctx||!this.sink.isConnected)throw new Error('Connect V2 sink first');
    const device=await LocalHeadphoneDevice.create(ctx,deviceId);
    const expectedGeneration=this.generation+1;
    try{
      await this.start(plan,device.destination);
      if(this.generation!==expectedGeneration||this.sink.getAudioContext()!==ctx||!this.active)
        throw new Error('Spatial output device activation superseded');
      this.device=device;
      this.deviceId=deviceId;
    }catch(error){
      device.dispose();
      throw error;
    }
  }

  /**
   * TODO 5.2/G7: Start auf dem gewählten Kopfhörergerät, sonst Standard.
   * Scheitert das Gerät (kein setSinkId, abgelehnt, verschwunden), wird sauber
   * auf den Standardausgang zurückgefallen; `fallbackError` nennt den Grund.
   * Main-Monitor/Main/PA bleiben unberührt (eigenes Audio-Element nur für 🎧 3D).
   */
  async startPreferred(plan:ClubPlan,deviceId:string|null):Promise<{deviceId:string|null;fallbackError?:string}>{
    if(!deviceId){await this.start(plan);return {deviceId:null};}
    const before=this.generation;
    try{
      await this.startOnDevice(plan,deviceId);
      return {deviceId};
    }catch(error){
      // Eine neuere Aktivierung hat übernommen: nicht zurückfallen.
      if(this.generation>before+1)throw error;
      const fallbackError=error instanceof Error?error.message:String(error);
      await this.start(plan);
      return {deviceId:null,fallbackError};
    }
  }
  /** Aktives eigenes Kopfhörergerät oder `null` (Standardausgang). */
  get outputDeviceId():string|null{return this.active?this.deviceId:null;}

  /** Privater HRIR-Binaural-Monitor (bleibt über Neuaufbau erhalten). */
  setBinaural(settings:{enabled?:boolean;volume?:number;yaw?:number;room?:number;head?:SofaSource|null}):void{
    if(typeof settings.enabled==='boolean')this.binaural.enabled=settings.enabled;
    if(typeof settings.volume==='number'&&Number.isFinite(settings.volume))this.binaural.volume=Math.max(0,Math.min(1,settings.volume));
    if(typeof settings.yaw==='number'&&Number.isFinite(settings.yaw))this.binaural.yaw=settings.yaw;
    if(typeof settings.room==='number'&&Number.isFinite(settings.room))this.binaural.room=Math.max(0,Math.min(1,settings.room));
    const headChanged=settings.head!==undefined&&settings.head!==this.binaural.head;
    if(settings.head!==undefined)this.binaural.head=settings.head;
    if(!this.active||!this.monitor)return;
    this.monitor.setHeadYaw(this.binaural.yaw);
    this.monitor.setHeadphoneVolume(this.binaural.volume);
    this.monitor.setMonitorRoom(this.binaural.room);
    if(headChanged)this.monitor.setHeadProfile(this.binaural.head?hrirSetFromSofa(this.binaural.head,this.context!.sampleRate):null);
    this.monitor.setBinaural(this.binaural.enabled);
  }
  get binauralSettings(){return {...this.binaural};}
  get channelCount():number{return this.monitor?.channelCount??0;}
  /**
   * Raumplan ohne Neuaufbau tauschen (gleiche Satellitenzahl). `false` ⇒
   * Aufrufer baut neu auf (`refresh`), weil Transport/Ring kanalgebunden sind.
   */
  updatePlan(plan:ClubPlan):boolean{
    if(!this.active||!this.monitor||plan.satellites.length!==this.monitor.channelCount)return false;
    this.monitor.updatePlan(plan);
    return this.sink.setSpatialPlan(plan);
  }
  /** Mute/Solo an den Bus (Rampe im Worklet) und Status an die Messung. */
  applyChannelStatus(status:{channelGains:readonly number[];muted:readonly boolean[];unassigned:readonly boolean[];
    speakerIds?:readonly string[];deviceChannels?:readonly (number|null)[]}):void{
    if(!this.active||!this.monitor)return;
    this.sink.setSpatialChannelGains(status.channelGains);
    const n=this.monitor.channelCount;
    const routing=status.speakerIds&&status.deviceChannels
      ?resolveRoomOutputRouting({speakerIds:status.speakerIds,deviceChannels:status.deviceChannels},n)
      :null;
    const map=routing?virtualOutputRouting(routing,n):Array.from({length:n},(_,i)=>i);
    // Ungültig/nicht zugeordnet wird nicht ausgegeben und im Meter markiert.
    const off=map.map((d)=>d===null);
    this.monitor.setMeterChannelStatus(status.muted,status.unassigned.map((u,i)=>u||off[i]));
    this.monitor.setVirtualOutputStatus(map,status.channelGains);
  }
  /** Interne VirtualSpatialOutput (virtuell, kein Hardwareausgang) – `null` ohne aktiven Monitor. */
  get virtualOutput(){return this.active?this.monitor?.virtualOutput??null:null;}
  subscribeVirtualOutput(consumer:VirtualSpatialOutputConsumer):()=>void{
    if(!this.active||!this.monitor)throw new Error('Spatial monitor inactive');
    return this.monitor.subscribeVirtualOutput(consumer);
  }
  /** Pegel vom angeschlossenen Gerät statt der internen Messung (`null` = intern). */
  setDeviceMeter(meter:((snapshot:PostRouterSnapshot)=>PostRouterSnapshot)|null):void{
    if(this.monitor)this.monitor.deviceMeter=meter;
  }

  /** Stop wet monitor before restoring dry stereo output. */
  stop():void{
    ++this.generation;
    this.stopInternal();
  }

  /** Call after sink reconnect/layout/device changes; never reuse stale SAB. */
  async refresh(plan:ClubPlan,destination?:AudioNode):Promise<void>{
    this.stop();
    await this.start(plan,destination);
  }

  private stopInternal():void{
    this.active=false;
    this.monitor?.disconnectHeadphones();
    try{this.fade?.disconnect();}catch{/* already disconnected */}
    this.fade=null;
    this.device?.dispose();
    this.device=null;
    this.deviceId=null;
    this.monitor?.dispose();
    this.monitor=null;
    this.sink.detachSpatialPcmTransport();
    if(this.silence){
      // Clear the insert even if the sink has reconnected to a new context.
      // Otherwise a stale zero-gain insert may keep a new sink silent.
      this.sink.setLocalMonitorInsert(null);
      try{this.silence.disconnect();}catch{/* already disconnected */}
      this.silence=null;
    }
    this.context=null;
    this.meter.clear();
  }
}
