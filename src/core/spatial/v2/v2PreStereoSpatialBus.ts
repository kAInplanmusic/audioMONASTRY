import {V2_CHANNELS,type V2Channel} from '../../audio/V2StudioGraph';
import type {V2MonitorGraph} from '../../audio/V2MonitorGraph';
import type {ClubPlan} from './clubPlanner';
import {assignSpatialOutputChannels} from './channelMapping';
import {adjacentPan2DInto} from './clubPlanner';
import type {SpatialVec2} from './model';
import {fillDemoMotionBlock,normalizeDemoMotion,type DemoMotionState,type DemoRoom} from './demoMotion';

/** Sample-genaue Demo-Bahn je Quelle (Zustand aus der Session, Zeit aus dem Audio-Thread). */
interface DemoSlot {state:DemoMotionState;room:DemoRoom;elapsedFrames:number;sampleRate:number;fadeIn:boolean}
const MAX_FRAMES=4096;

/**
 * Genuine source-aware spatial bus, built from the already-rendered V2 channel
 * strip taps BEFORE main/cue stereo summation. No re-render of the V2 graph.
 * Output is planar N-channel PCM and is only valid until the next render.
 * Master inserts are intentionally not represented in this pre-master bus.
 */
export class V2PreStereoSpatialBus {
  readonly channelCount:number;
  private readonly plan:ClubPlan;
  private readonly positions=new Map<V2Channel,SpatialVec2>();
  private output:Float32Array[]=[];
  private blockSize=0;
  /**
   * Block-genaue Rampen: Gewichte des vorigen Blocks je Quelle (vorbelegt).
   * Eine Positionsänderung blendet innerhalb EINES Blocks linear vom alten zum
   * neuen Gewichtsvektor – kein Sprung an der Blockgrenze. Keine Allokation im Render.
   */
  private readonly prevGains:Float32Array[];
  private readonly targetGains:Float32Array;
  private readonly primed:boolean[];
  private readonly demos:(DemoSlot|null)[];
  private readonly demoX=new Float32Array(MAX_FRAMES);
  private readonly demoY=new Float32Array(MAX_FRAMES);
  private readonly pan={first:0,second:0,gainFirst:0,gainSecond:0};
  constructor(plan:ClubPlan){
    this.plan=assignSpatialOutputChannels(plan);
    this.channelCount=this.plan.satellites.length;
    this.prevGains=V2_CHANNELS.map(()=>new Float32Array(this.channelCount));
    this.targetGains=new Float32Array(this.channelCount);
    this.primed=V2_CHANNELS.map(()=>false);
    this.demos=V2_CHANNELS.map(()=>null);
  }
  /**
   * Demo-Bahn sample-genau im Render. `elapsedSec` = Sekunden seit Demo-Start
   * zum Beginn des NÄCHSTEN Render-Blocks. `null` beendet die Demo; der
   * statische Pfad rampt dann vom letzten Bahn-Gewicht weiter (kein Sprung).
   * Nicht im Render-Callback aufrufen (Nachricht vom Haupt-Thread).
   */
  setDemoMotion(track:V2Channel,state:DemoMotionState|null,room:DemoRoom|null,elapsedSec:number,sampleRate:number):void{
    const t=V2_CHANNELS.indexOf(track);
    if(t<0)throw new RangeError('Invalid spatial track');
    state=state?normalizeDemoMotion(state):null;
    if(!state||!room||state.kind==='off'||state.kind==='solo'){this.demos[t]=null;return;}
    if(!(sampleRate>0)||!(room.widthM>0)||!(room.depthM>0))throw new RangeError('Invalid demo timing');
    const prev=this.demos[t];
    this.demos[t]={state,room,sampleRate,
      elapsedFrames:Math.max(0,Math.round((Number.isFinite(elapsedSec)?elapsedSec:0)*sampleRate)),
      fadeIn:prev===null};
  }
  hasDemoMotion(track:V2Channel):boolean{return this.demos[V2_CHANNELS.indexOf(track)]!=null;}
  setTrackPosition(track:V2Channel,position:SpatialVec2):void{
    if(!V2_CHANNELS.includes(track)||!Number.isFinite(position.x)||!Number.isFinite(position.y))
      throw new RangeError('Invalid spatial track position');
    this.positions.set(track,{...position});
  }
  /** Requires studio.render(ctx) to have completed for the current block. */
  renderFromProcessedGraph(studio:V2MonitorGraph,frames:number):readonly Float32Array[]{
    if(!Number.isSafeInteger(frames)||frames<1||frames>4096)throw new RangeError('Invalid quantum');
    if(this.blockSize!==frames){
      this.output=Array.from({length:this.channelCount},()=>new Float32Array(frames));
      this.blockSize=frames;
    }
    for(const out of this.output)out.fill(0);
    const policy=studio.monitorPlan;
    const mainGain=policy.mainMonitorGain;
    const cueGain=policy.cueGain;
    if(mainGain===0&&cueGain===0){
      // Bahnzeit läuft weiter, auch wenn gerade nichts hörbar ist.
      for(const d of this.demos)if(d)d.elapsedFrames+=frames;
      return this.output;
    }
    const tgt=this.targetGains;
    const inv=1/frames;
    for(let t=0;t<V2_CHANNELS.length;t++){
      const track=V2_CHANNELS[t];
      // MAIN: post-fader, pre-stereo-pan mono tap; CUE: pre-fader gain.
      const main=studio.gains.get(track)?.outputs[0].buffer?.[0];
      const cue=studio.cueGains.get(track)?.outputs[0].buffer?.[0];
      const prev=this.prevGains[t];
      const demo=this.demos[t];
      if(demo&&this.renderDemo(demo,prev,main,cue,mainGain,cueGain,frames,t))continue;
      const pos=this.positions.get(track)??this.plan.listenerM;
      const p=this.pan;
      adjacentPan2DInto(this.plan,pos.x,pos.y,p);
      const first=this.plan.satellites[p.first].outputChannel as number;
      const second=this.plan.satellites[p.second].outputChannel as number;
      tgt.fill(0);
      tgt[first]+=p.gainFirst;
      tgt[second]+=p.gainSecond;
      if(!this.primed[t]){prev.set(tgt);this.primed[t]=true;}
      for(let c=0;c<this.channelCount;c++){
        const g0=prev[c],g1=tgt[c];
        if(g0===0&&g1===0)continue;
        const out=this.output[c];
        const dg=(g1-g0)*inv;
        for(let i=0;i<frames;i++){
          const x=(mainGain*(main?.[i]??0))+(cueGain*(cue?.[i]??0));
          const safe=Number.isFinite(x)?x:0;
          out[i]+=safe*(g0+dg*(i+1));
        }
      }
      prev.set(tgt);
    }
    return this.output;
  }
  /**
   * Bahn-Position je Sample → konstante-Leistung-Gewichte je Sample.
   * Erster Demo-Block blendet linear vom bisherigen Gewichtsvektor ein;
   * am Ende steht das Gewicht des letzten Samples in `prev`. Keine Allokation.
   */
  private renderDemo(demo:DemoSlot,prev:Float32Array,main:Float32Array|undefined,cue:Float32Array|undefined,
    mainGain:number,cueGain:number,frames:number,t:number):boolean{
    const startSec=demo.elapsedFrames/demo.sampleRate;
    if(!fillDemoMotionBlock(demo.state,demo.room,startSec,demo.sampleRate,this.demoX,this.demoY,frames))return false;
    demo.elapsedFrames+=frames;
    const p=this.pan,sats=this.plan.satellites;
    const fade=demo.fadeIn&&this.primed[t];
    const inv=1/frames;
    for(let i=0;i<frames;i++){
      const x=(mainGain*(main?.[i]??0))+(cueGain*(cue?.[i]??0));
      const safe=Number.isFinite(x)?x:0;
      adjacentPan2DInto(this.plan,this.demoX[i],this.demoY[i],p);
      const a=sats[p.first].outputChannel as number,b=sats[p.second].outputChannel as number;
      if(fade){
        const w=(i+1)*inv;
        for(let c=0;c<this.channelCount;c++){
          const g0=prev[c];
          if(g0!==0)this.output[c][i]+=safe*g0*(1-w);
        }
        this.output[a][i]+=safe*p.gainFirst*w;
        this.output[b][i]+=safe*p.gainSecond*w;
      }else{
        this.output[a][i]+=safe*p.gainFirst;
        this.output[b][i]+=safe*p.gainSecond;
      }
    }
    demo.fadeIn=false;
    prev.fill(0);
    prev[sats[p.first].outputChannel as number]+=p.gainFirst;
    prev[sats[p.second].outputChannel as number]+=p.gainSecond;
    this.primed[t]=true;
    return true;
  }
}
