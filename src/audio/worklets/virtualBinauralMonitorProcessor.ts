/**
 * Local 12/16/24/32 mono-stem -> stereo headphone monitor worklet.
 * Input i is canonical spatial speaker channel i; never connect a stereo mix
 * to these inputs. Bypass (Standard) = approximativer ITD/ILD-Stereo-Renderer,
 * bitgleich zum bisherigen Verhalten. Binaural an = HRIR-Faltung (MIT KEMAR)
 * der VirtualSpatialOutput-Satellitenframes je Lautsprecherrichtung, dann
 * eigene Kopfhörerlautstärke und Limiter (TODO 5.2). Privat je Nutzer.
 */
import {BinauralHrirConvolver,StereoPeakLimiter} from '../../core/spatial/v2/hrir/binauralHrirConvolver';
import {speakerHeadDirection} from '../../core/spatial/v2/binauralGeometry';
import {assignSpatialOutputChannels} from '../../core/spatial/v2/channelMapping';
import {VirtualBinauralRenderer} from '../../core/spatial/v2/virtualBinauralRenderer';
import type {HrirSet} from '../../core/spatial/v2/hrir/hrirSet';
import {MonitorRoomStage,distanceGains} from '../../core/spatial/v2/monitorRoom';
import type {ClubPlan} from '../../core/spatial/v2/clubPlanner';
import {SpatialPcmTransport,type SpatialPcmShared} from '../../core/spatial/v2/spatialPcmTransport';
import {PostRouterMeterWriter,type SpatialMeterRingShared} from '../../core/spatial/v2/postRouterMeter';
import {subAssignmentForPlan} from '../../core/spatial/v2/bassManagement';
import {VirtualSpatialOutputWriter,type VirtualSpatialOutputRingShared} from '../../core/spatial/v2/virtualSpatialOutput';

const Base: typeof AudioWorkletProcessor =
  (typeof AudioWorkletProcessor === 'undefined'
    ? class {port={onmessage:null as ((e:MessageEvent)=>void)|null,postMessage:(_m:unknown)=>{}};}
    : AudioWorkletProcessor) as typeof AudioWorkletProcessor;

export class VirtualBinauralMonitorProcessor extends Base {
  private renderer:VirtualBinauralRenderer|null=null;
  private sharedPcm:SpatialPcmTransport|null=null;
  private channelCount=0;
  private readonly silent=new Float32Array(128);
  private inputs:Float32Array[]=[];
  /** Echte Post-Router-Messung in einen vorbelegten Ring (kein postMessage im Render). */
  private meter:PostRouterMeterWriter|null=null;
  private meterEnabled=false;
  /** Interne VirtualSpatialOutput hinter dem Bus (Mute/Solo-Gate, deviceMap, Subs). */
  private vso:VirtualSpatialOutputWriter|null=null;
  /** HRIR-Binauralzweig (im Nachrichten-Handler gebaut, nie in process()). */
  private hrir:BinauralHrirConvolver|null=null;
  private limiter:StereoPeakLimiter|null=null;
  private planAz=new Float64Array(0);
  private planGain=new Float64Array(0);
  /** Sub je Busskanal (nächster Sub laut Raumplan), für das Bass-Management der VSO. */
  private subOf:number[]=[];
  private yaw=0;
  private plan:ClubPlan|null=null;
  /** Eigenes Kopfprofil (SOFA); `null` = Standardkopf. */
  private headSet:HrirSet|null=null;
  /** Neue Faltung nach Profilwechsel: Austausch erst, wenn der Zweig leise geblendet ist. */
  private hrirNext:BinauralHrirConvolver|null=null;
  private room:MonitorRoomStage|null=null;
  private roomAmount=0;
  private binauralWanted=false;
  /** Mischanteil binaural (0 = reiner Bypass, bitgleich). */
  private mix=0;
  private mixStep=1/(0.02*48000);
  private volume=1;
  private volumeTarget=1;
  private volumeStep=1/(0.01*48000);
  private readonly bl=new Float32Array(128);
  private readonly br=new Float32Array(128);
  /** Richtungen aus dem Raumplan (relativ zum Hörer) in den Faltungszweig. */
  private loadPlanDirections(plan:ClubPlan,immediate:boolean):void{
    const sr=typeof sampleRate==='number'?sampleRate:48000;
    const mapped=assignSpatialOutputChannels(plan);
    const n=mapped.satellites.length;
    this.plan=mapped;
    if(!this.hrir||this.hrir.channels!==n){
      this.hrir=new BinauralHrirConvolver(n,sr,128,this.headSet?{hrirSet:this.headSet}:{});
      this.hrirNext=null;
      this.limiter=new StereoPeakLimiter(sr);
      this.room=new MonitorRoomStage(n,sr);this.room.setAmount(this.roomAmount);
      this.mixStep=1/(0.02*sr);this.volumeStep=1/(0.01*sr);
      immediate=true;
    }
    this.planAz=new Float64Array(n);this.planGain=new Float64Array(n);
    const distance=distanceGains(mapped,this.roomAmount);
    mapped.satellites.forEach((s,i)=>{
      const ch=s.outputChannel as number;
      this.planAz[ch]=speakerHeadDirection(s.positionM,mapped.listenerM).azimuthDeg;
      this.planGain[ch]=distance[i]/Math.sqrt(n);
    });
    this.subOf=subAssignmentForPlan(mapped);
    this.vso?.setSubAssignment(this.subOf);
    this.pushDirections(immediate);
  }
  private pushDirections(immediate:boolean):void{
    if(!this.hrir)return;
    const az=this.planAz.map(a=>a-this.yaw);
    this.hrir.setDirections(az,this.planGain,immediate);
    this.hrirNext?.setDirections(az,this.planGain,true);
    if(this.plan)this.room?.configure(this.plan,this.yaw);
  }
  /** Kopfprofil wechseln: Faltung im Nachrichten-Handler bauen, Tausch in der leisen Phase. */
  private loadHeadSet(set:HrirSet|null):void{
    const sr=typeof sampleRate==='number'?sampleRate:48000;
    if(set&&(set.sampleRate!==sr||!set.kernels.every(k=>k.length===2&&k.every(x=>x.length===set.taps))))throw new RangeError('Head profile format mismatch');
    this.headSet=set;
    if(!this.hrir)return;
    this.hrirNext=new BinauralHrirConvolver(this.hrir.channels,sr,128,set?{hrirSet:set}:{});
    this.pushDirections(false);
  }
  constructor(){
    super();
    this.port.onmessage=(e:MessageEvent)=>{
      const m=e.data;
      if(m?.type==='configure'){
        try{
          const plan=m.plan as ClubPlan;
          const renderer=new VirtualBinauralRenderer(plan,typeof sampleRate==='number'?sampleRate:48000,128);
          this.sharedPcm=null;
          this.renderer=renderer;
          this.channelCount=renderer.channelCount;
          this.inputs=Array.from({length:this.channelCount},()=>this.silent);
          this.meter=null;this.vso=null;
          this.hrir=null;this.loadPlanDirections(plan,true);
          this.port.postMessage({type:'ready',channels:this.channelCount});
        }catch(err){
          this.renderer=null;this.channelCount=0;this.inputs=[];
          this.meter=null;this.vso=null;
          this.port.postMessage({type:'error',reason:String(err)});
        }
      }else if(m?.type==='plan'){
        // Raumplan tauschen ohne Transport/Ring zu verlieren (gleiche Kanalzahl).
        // Neuer Renderer entsteht hier im Nachrichten-Handler, nie in process().
        try{
          const plan=m.plan as ClubPlan;
          if(!this.renderer||plan.satellites.length!==this.channelCount)throw new RangeError('Plan channel mismatch');
          const renderer=new VirtualBinauralRenderer(plan,typeof sampleRate==='number'?sampleRate:48000,128);
          renderer.setHeadYaw(this.yaw);
          this.renderer=renderer;
          this.loadPlanDirections(plan,false);
          this.port.postMessage({type:'plan-ready',channels:this.channelCount});
        }catch(err){this.port.postMessage({type:'plan-error',reason:String(err)});}
      }else if(m?.type==='spatial-pcm-transport'){
        try{
          const shared=m.shared as SpatialPcmShared;
          if(shared.sampleRate!==(typeof sampleRate==='number'?sampleRate:48000)||
            shared.channels!==this.channelCount||!this.renderer)
            throw new RangeError('Spatial monitor PCM format mismatch');
          this.sharedPcm=new SpatialPcmTransport(shared);
          this.port.postMessage({type:'spatial-pcm-ready',channels:this.channelCount});
        }catch(e){
          this.sharedPcm=null;
          this.port.postMessage({type:'spatial-pcm-error',reason:String(e)});
        }
      }else if(m?.type==='spatial-pcm-disable'){
        this.sharedPcm=null;
      }else if(m?.type==='head-yaw'){
        try{
          this.renderer?.setHeadYaw(m.degrees);
          this.yaw=((m.degrees+180)%360+360)%360-180;
          this.pushDirections(false);
        }catch{/* invalid orientation: retain prior */}
      }else if(m?.type==='head-profile'){
        try{
          this.loadHeadSet(m.set as HrirSet|null);
          this.port.postMessage({type:'head-profile-state',custom:this.headSet!==null});
        }catch(err){this.port.postMessage({type:'head-profile-error',reason:String(err)});}
      }else if(m?.type==='monitor-room'){
        const amount=Number(m.amount);
        if(Number.isFinite(amount)){
          this.roomAmount=Math.max(0,Math.min(1,amount));
          this.room?.setAmount(this.roomAmount);
          if(this.plan)this.loadPlanDirections(this.plan,false);
        }
      }else if(m?.type==='binaural'){
        const on=m.enabled===true&&this.hrir!==null;
        // Einschalten aus vollem Bypass: alte Historie verwerfen, dann einblenden.
        if(on&&!this.binauralWanted&&this.mix===0){this.hrir?.reset();this.limiter?.reset();this.room?.reset();}
        this.binauralWanted=on;
        this.port.postMessage({type:'binaural-state',enabled:on});
      }else if(m?.type==='headphone-volume'){
        const g=Number(m.gain);
        if(Number.isFinite(g))this.volumeTarget=Math.max(0,Math.min(1,g));
      }else if(m?.type==='meter-ring'){
        try{
          const ring=m.ring as SpatialMeterRingShared|null;
          if(ring&&ring.channels!==this.channelCount)throw new RangeError('Meter ring channel mismatch');
          this.meter=ring?new PostRouterMeterWriter(ring):null;
        }catch{this.meter=null;}
      }else if(m?.type==='meter-channel-status'){
        const muted=Array.isArray(m.muted)?m.muted:[],unassigned=Array.isArray(m.unassigned)?m.unassigned:[];
        for(let c=0;c<this.channelCount;c++)this.meter?.setChannelStatus(c,muted[c]===true,unassigned[c]===true);
      }else if(m?.type==='meter-enabled'){
        this.meterEnabled=m.enabled===true;
      }else if(m?.type==='vso-ring'){
        try{
          const ring=m.ring as VirtualSpatialOutputRingShared|null;
          if(ring&&ring.satellites!==this.channelCount)throw new RangeError('Virtual output channel mismatch');
          this.vso=ring?new VirtualSpatialOutputWriter(ring):null;
          this.vso?.setSubAssignment(this.subOf);
          this.port.postMessage({type:'vso-ready',channels:this.vso?.deviceChannels??0});
        }catch(err){this.vso=null;this.port.postMessage({type:'vso-error',reason:String(err)});}
      }else if(m?.type==='vso-status'){
        if(Array.isArray(m.channelMap))this.vso?.setRouting(m.channelMap);
        if(Array.isArray(m.gains))this.vso?.setChannelGates(m.gains);
      }else if(m?.type==='vso-pull'){
        // Fallback ohne SharedArrayBuffer: Kopie im Nachrichten-Handler, nie in process().
        if(this.vso){
          const p=this.vso.exportSince(typeof m.from==='number'?m.from:0);
          this.port.postMessage({type:'vso-frames',...p},[p.data.buffer,p.frames.buffer] as any);
        }
      }else if(m?.type==='reset'){
        this.renderer?.reset();this.vso?.reset();this.hrir?.reset();this.limiter?.reset();this.room?.reset();
      }
    };
  }
  process(inputs:Float32Array[][],outputs:Float32Array[][]):boolean{
    const l=outputs[0]?.[0],r=outputs[0]?.[1];
    if(!l||!r)return true;
    l.fill(0);r.fill(0);
    if(!this.renderer||l.length!==128||r.length!==128)return true;
    const transport=this.sharedPcm;
    const shared=transport?.consume();
    const meter=this.meterEnabled?this.meter:null;
    for(let i=0;i<this.channelCount;i++){
      const direct=inputs[i]?.[0]?.length===128?inputs[i][0]:null;
      this.inputs[i]=shared?.[i]??direct??this.silent;
      if(meter&&!shared&&!direct)meter.markDisconnected(i);
    }
    const now=typeof currentFrame==='number'?currentFrame:0;
    const vso=this.vso;
    if(vso)vso.process(this.inputs,now+128);
    if(meter){
      if(transport&&!transport.lastFresh)meter.markUnderrun();
      // Messpunkt: Frames der VirtualSpatialOutput (nach Gate/Routing), sonst Busskanäle.
      meter.accumulate(vso?vso.logical:this.inputs,128,now+128);
    }
    const target=this.binauralWanted?1:0;
    if(this.hrirNext&&(this.volume===0||this.mix===0)){this.hrir=this.hrirNext;this.hrirNext=null;}
    const hrir=this.hrir;
    // Bypass: Stereo-Monitor unverändert aus den Busskanälen (bitgleich).
    if(this.mix===0&&target===0||!hrir){
      const stereo=this.renderer.process(this.inputs);
      l.set(stereo[0]);r.set(stereo[1]);
      return true;
    }
    // Binaural: Satellitenframes der VirtualSpatialOutput (nach Gate), sonst Busskanäle.
    const satellites=vso?vso.logical:this.inputs;
    const bin=hrir.process(satellites);
    const bl=this.bl,br=this.br;
    bl.set(bin[0]);br.set(bin[1]);
    this.room?.addInto(satellites,bl,br,128);
    let v=this.volume;
    const volumeTarget=this.hrirNext?0:this.volumeTarget;
    for(let n=0;n<128;n++){
      if(v<volumeTarget)v=Math.min(volumeTarget,v+this.volumeStep);
      else if(v>volumeTarget)v=Math.max(volumeTarget,v-this.volumeStep);
      bl[n]*=v;br[n]*=v;
    }
    this.volume=v;
    this.limiter!.process(bl,br,128);
    if(this.mix===1&&target===1){l.set(bl);r.set(br);return true;}
    const stereo=this.renderer.process(this.inputs);
    let w=this.mix;
    for(let n=0;n<128;n++){
      w=target>w?Math.min(1,w+this.mixStep):Math.max(0,w-this.mixStep);
      l[n]=stereo[0][n]+(bl[n]-stereo[0][n])*w;
      r[n]=stereo[1][n]+(br[n]-stereo[1][n])*w;
    }
    this.mix=w;
    return true;
  }
}
if(typeof registerProcessor!=='undefined')
  registerProcessor('virtual-binaural-monitor',VirtualBinauralMonitorProcessor as any);
