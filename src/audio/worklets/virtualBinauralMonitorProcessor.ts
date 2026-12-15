/**
 * Local 12/16/24/32 mono-stem -> stereo headphone monitor worklet.
 * Input i is canonical spatial speaker channel i; never connect a stereo mix
 * to these inputs. This is an approximate ITD/ILD fallback, NOT measured HRTF.
 */
import {VirtualBinauralRenderer} from '../../core/spatial/v2/virtualBinauralRenderer';
import type {ClubPlan} from '../../core/spatial/v2/clubPlanner';
import {SpatialPcmTransport,type SpatialPcmShared} from '../../core/spatial/v2/spatialPcmTransport';
import {PostRouterMeterWriter,type SpatialMeterRingShared} from '../../core/spatial/v2/postRouterMeter';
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
          this.renderer=new VirtualBinauralRenderer(plan,typeof sampleRate==='number'?sampleRate:48000,128);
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
        try{this.renderer?.setHeadYaw(m.degrees);}catch{/* invalid orientation: retain prior */}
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
        this.renderer?.reset();this.vso?.reset();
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
    // Stereo-Monitor unverändert aus den Busskanälen.
    const stereo=this.renderer.process(this.inputs);
    l.set(stereo[0]);r.set(stereo[1]);
    return true;
  }
}
if(typeof registerProcessor!=='undefined')
  registerProcessor('virtual-binaural-monitor',VirtualBinauralMonitorProcessor as any);
