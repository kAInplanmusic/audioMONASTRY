import {isSilent} from '../../audio/PortBuffers';
import {V2_CHANNELS,type V2Channel} from '../../audio/V2StudioGraph';
import type {ClubPlan} from './clubPlanner';
import {assignSpatialOutputChannels} from './channelMapping';
import {PlanPanner} from './panLaw';
import type {SpatialVec2} from './model';
import {SPATIAL_MAX_SATELLITES,SOLO_GAIN_CAP,CHANNEL_GAIN_RAMP_MS} from './roomMonitorPlan';
import {fillDemoMotionBlock,normalizeDemoMotion,type DemoMotionState,type DemoRoom} from './demoMotion';

/** Sample-genaue Demo-Bahn je Quelle (Zustand aus der Session, Zeit aus dem Audio-Thread). */
interface DemoSlot {state:DemoMotionState;room:DemoRoom;elapsedFrames:number;sampleRate:number;fadeIn:boolean}
/** Abgriffe des schon gerechneten V2-Graphen; `V2MonitorGraph` erfüllt das, der Offline-Render liefert eigene. */
interface MonoTap {outputs:readonly {buffer:readonly Float32Array[]|null}[]}
export interface SpatialTapSource {
  readonly monitorPlan:{mainMonitorGain:number;cueGain:number};
  readonly gains:ReadonlyMap<V2Channel,MonoTap>;
  readonly cueGains:ReadonlyMap<V2Channel,MonoTap>;
}
const MAX_FRAMES=4096;
/** Vorbelegung für den größten Plan (32 Satelliten); Subs laufen nicht über diesen Bus. */
const MAX_CH=SPATIAL_MAX_SATELLITES;

/**
 * Genuine source-aware spatial bus, built from the already-rendered V2 channel
 * strip taps BEFORE main/cue stereo summation. No re-render of the V2 graph.
 * Output is planar N-channel PCM and is only valid until the next render.
 * Master inserts are intentionally not represented in this pre-master bus.
 */
export class V2PreStereoSpatialBus {
  channelCount:number;
  private plan:ClubPlan;
  /** Panner des aktuellen Plans (Gesetz aus `plan.panLaw`, Tabelle beim Planwechsel vorberechnet). */
  private panner:PlanPanner;
  private readonly positions=new Map<V2Channel,SpatialVec2>();
  /** Vorbelegte Ausgänge (MAX_CH) und die Sicht auf die aktiven `channelCount`. */
  private buffers:Float32Array[]=[];
  private output:Float32Array[]=[];
  private blockSize=0;
  /** Mute/Solo je Busskanal: aktueller Wert, Ziel, Schritt je Sample (vorbelegt). */
  private readonly chGain=new Float32Array(MAX_CH).fill(1);
  private readonly chTarget=new Float32Array(MAX_CH).fill(1);
  private chStep=1/480;
  /** Quell-Pegelgrenze (Demo-Solo) je Quelle: aktuell/Ziel, blockweise Rampe. */
  private readonly srcGain=new Float32Array(V2_CHANNELS.length).fill(1);
  private readonly srcTarget=new Float32Array(V2_CHANNELS.length).fill(1);
  /**
   * Block-genaue Rampen: Gewichte des vorigen Blocks je Quelle (vorbelegt).
   * Eine Positionsänderung blendet innerhalb EINES Blocks linear vom alten zum
   * neuen Gewichtsvektor – kein Sprung an der Blockgrenze. Keine Allokation im Render.
   */
  private readonly prevGains:Float32Array[];
  private readonly targetGains:Float32Array;
  private readonly primed:boolean[];
  /** Position, zu der `prevGains` gehört (NaN = neu rechnen). */
  private readonly settledX:Float64Array;
  private readonly settledY:Float64Array;
  private readonly demos:(DemoSlot|null)[];
  private readonly demoX=new Float32Array(MAX_FRAMES);
  private readonly demoY=new Float32Array(MAX_FRAMES);
  private readonly spreadGains=new Float64Array(MAX_CH);
  private readonly pan={first:0,second:0,gainFirst:0,gainSecond:0};
  constructor(plan:ClubPlan){
    this.plan=assignSpatialOutputChannels(plan);
    this.channelCount=this.plan.satellites.length;
    this.panner=new PlanPanner(this.plan);
    this.prevGains=V2_CHANNELS.map(()=>new Float32Array(MAX_CH));
    this.targetGains=new Float32Array(MAX_CH);
    this.primed=V2_CHANNELS.map(()=>false);
    this.settledX=new Float64Array(V2_CHANNELS.length).fill(NaN);
    this.settledY=new Float64Array(V2_CHANNELS.length).fill(NaN);
    this.demos=V2_CHANNELS.map(()=>null);
  }
  /**
   * Plan tauschen (Nachricht vom Haupt-Thread, nie im Render). Gleiche
   * Satellitenzahl wie der Transport; sonst muss der Monitor neu aufgebaut
   * werden (Transport/Ring sind kanalgebunden). Puffer bleiben vorbelegt;
   * die Positionen blenden innerhalb eines Blocks vom alten Gewichtsvektor über.
   */
  setPlan(plan:ClubPlan):void{
    const mapped=assignSpatialOutputChannels(plan);
    if(mapped.satellites.length!==this.channelCount)throw new RangeError('Spatial plan channel count differs from transport');
    this.plan=mapped;
    // Tabelle hier (Nachricht), nie im Render. Statischer Pfad blendet über
    // prevGains innerhalb eines Blocks; laufende Demo-Bahnen blenden ebenso
    // vom letzten Gewichtsvektor über (Gesetz-/Positionswechsel klickfrei).
    this.panner=new PlanPanner(mapped);
    this.settledX.fill(NaN);
    for(const d of this.demos)if(d)d.fadeIn=true;
  }
  /** Aktives Panning-Gesetz (Diagnose/Tests). */
  get panLaw(){return this.panner.law;}
  /**
   * Mute/Solo je Busskanal (Nachricht vom Haupt-Thread). Werte 0..1; alles
   * über SOLO_GAIN_CAP bei Solo begrenzt der Aufrufer (roomMonitorPlan). Hier
   * wird nie über 1 verstärkt. Lineare Rampe über CHANNEL_GAIN_RAMP_MS.
   */
  setChannelGains(gains:ArrayLike<number>,sampleRate:number):void{
    if(!(sampleRate>0))throw new RangeError('Invalid sample rate');
    for(let c=0;c<MAX_CH;c++){
      const g=c<gains.length?Number(gains[c]):1;
      this.chTarget[c]=Number.isFinite(g)?Math.max(0,Math.min(1,g)):0;
    }
    this.chStep=1/Math.max(1,Math.round(CHANNEL_GAIN_RAMP_MS/1000*sampleRate));
  }
  channelGain(channel:number):number{return this.chGain[channel]??0;}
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
    // Solo legt die Quelle ganz auf einen Satelliten: Pegel auf SOLO_GAIN_CAP begrenzen.
    this.srcTarget[t]=state?.kind==='solo'?SOLO_GAIN_CAP:1;
    if(!state||!room||state.kind==='off'||state.kind==='solo'){this.demos[t]=null;return;}
    if(!(sampleRate>0)||!(room.widthM>0)||!(room.depthM>0))throw new RangeError('Invalid demo timing');
    const prev=this.demos[t];
    this.demos[t]={state,room,sampleRate,
      elapsedFrames:Math.max(0,Math.round((Number.isFinite(elapsedSec)?elapsedSec:0)*sampleRate)),
      fadeIn:prev===null};
  }
  /** Positionen und laufende Bahnen eines abgelösten Busses übernehmen (andere Satellitenzahl). */
  adoptSources(previous:V2PreStereoSpatialBus):void{
    for(const [track,position] of previous.positions)this.positions.set(track,position);
    previous.demos.forEach((d,t)=>{this.demos[t]=d;});
    this.srcGain.set(previous.srcGain);this.srcTarget.set(previous.srcTarget);
  }
  hasDemoMotion(track:V2Channel):boolean{return this.demos[V2_CHANNELS.indexOf(track)]!=null;}
  setTrackPosition(track:V2Channel,position:SpatialVec2):void{
    if(!V2_CHANNELS.includes(track)||!Number.isFinite(position.x)||!Number.isFinite(position.y))
      throw new RangeError('Invalid spatial track position');
    this.positions.set(track,{...position});
  }
  /** Requires studio.render(ctx) to have completed for the current block. */
  renderFromProcessedGraph(studio:SpatialTapSource,frames:number):readonly Float32Array[]{
    if(!Number.isSafeInteger(frames)||frames<1||frames>4096)throw new RangeError('Invalid quantum');
    if(this.blockSize!==frames){
      // Nur bei Änderung der Blockgröße (praktisch einmal); alle MAX_CH vorbelegt.
      this.buffers=Array.from({length:MAX_CH},()=>new Float32Array(frames));
      this.blockSize=frames;
      this.output=[];
    }
    if(this.output.length!==this.channelCount)this.output=this.buffers.slice(0,this.channelCount);
    for(let c=0;c<this.channelCount;c++)this.output[c].fill(0);
    const policy=studio.monitorPlan;
    const mainGain=policy.mainMonitorGain;
    const cueGain=policy.cueGain;
    if(mainGain===0&&cueGain===0){
      // Bahnzeit läuft weiter, auch wenn gerade nichts hörbar ist.
      for(const d of this.demos)if(d)d.elapsedFrames+=frames;
      this.chGain.set(this.chTarget);this.srcGain.set(this.srcTarget);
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
      const s0=this.srcGain[t],s1=this.srcTarget[t],ds=(s1-s0)*inv;
      this.srcGain[t]=s1;
      if(demo&&!this.panner.spread&&this.renderDemo(demo,prev,main,cue,mainGain,cueGain,frames,t,s0,ds))continue;
      const pos=this.positions.get(track)??this.plan.listenerM;
      let x=pos.x,y=pos.y;
      if(demo&&this.demoBlockEnd(demo,frames)){x=this.demoX[0];y=this.demoY[0];}
      // Stille Leitung: nichts zu verteilen, nur die Gewichte müssen zur Position passen.
      const silent=isSilent(main,frames)&&isSilent(cue,frames);
      if(silent&&this.settledX[t]===x&&this.settledY[t]===y)continue;
      tgt.fill(0);
      this.addGains(x,y,tgt);
      if(!this.primed[t]){prev.set(tgt);this.primed[t]=true;}
      this.settledX[t]=x;this.settledY[t]=y;
      if(silent){prev.set(tgt);continue;}
      for(let c=0;c<this.channelCount;c++){
        const g0=prev[c],g1=tgt[c];
        if(g0===0&&g1===0)continue;
        const out=this.output[c];
        const dg=(g1-g0)*inv;
        for(let i=0;i<frames;i++){
          const x=(mainGain*(main?.[i]??0))+(cueGain*(cue?.[i]??0));
          const safe=Number.isFinite(x)?x*(s0+ds*(i+1)):0;
          out[i]+=safe*(g0+dg*(i+1));
        }
      }
      prev.set(tgt);
    }
    this.applyChannelGains(frames);
    return this.output;
  }
  /** Zielgewichte je Busskanal für eine Position. Keine Allokation. */
  private addGains(x:number,y:number,tgt:Float32Array):void{
    const sats=this.plan.satellites;
    if(this.panner.spread){
      this.panner.gainsInto(x,y,this.spreadGains);
      for(let i=0;i<sats.length;i++)tgt[sats[i].outputChannel as number]+=this.spreadGains[i];
      return;
    }
    const p=this.pan;
    this.panner.panInto(x,y,p);
    tgt[sats[p.first].outputChannel as number]+=p.gainFirst;
    tgt[sats[p.second].outputChannel as number]+=p.gainSecond;
  }
  /**
   * Flächen-Verfahren in der Demo: Gewichte am Blockende, dazwischen die lineare
   * Rampe des statischen Pfads (32 Gewichte je Sample wären unnötig teuer).
   */
  private demoBlockEnd(demo:DemoSlot,frames:number):boolean{
    demo.elapsedFrames+=frames;
    demo.fadeIn=false;
    return fillDemoMotionBlock(demo.state,demo.room,demo.elapsedFrames/demo.sampleRate,demo.sampleRate,this.demoX,this.demoY,1);
  }
  /** Mute/Solo nach dem Mischen, lineare Rampe je Sample. Keine Allokation. */
  private applyChannelGains(frames:number):void{
    const step=this.chStep;
    for(let c=0;c<this.channelCount;c++){
      let g=this.chGain[c];
      const tgt=this.chTarget[c];
      if(g===tgt){
        if(g===1)continue;
        if(g===0){this.output[c].fill(0);continue;}
      }
      const out=this.output[c];
      for(let i=0;i<frames;i++){
        if(g<tgt){g+=step;if(g>tgt)g=tgt;}else if(g>tgt){g-=step;if(g<tgt)g=tgt;}
        out[i]*=g;
      }
      this.chGain[c]=g;
    }
  }
  /**
   * Bahn-Position je Sample → konstante-Leistung-Gewichte je Sample.
   * Erster Demo-Block blendet linear vom bisherigen Gewichtsvektor ein;
   * am Ende steht das Gewicht des letzten Samples in `prev`. Keine Allokation.
   */
  private renderDemo(demo:DemoSlot,prev:Float32Array,main:Float32Array|undefined,cue:Float32Array|undefined,
    mainGain:number,cueGain:number,frames:number,t:number,s0:number,ds:number):boolean{
    const startSec=demo.elapsedFrames/demo.sampleRate;
    if(!fillDemoMotionBlock(demo.state,demo.room,startSec,demo.sampleRate,this.demoX,this.demoY,frames))return false;
    demo.elapsedFrames+=frames;
    const p=this.pan,sats=this.plan.satellites;
    const fade=demo.fadeIn&&this.primed[t];
    const inv=1/frames;
    for(let i=0;i<frames;i++){
      const x=(mainGain*(main?.[i]??0))+(cueGain*(cue?.[i]??0));
      const safe=Number.isFinite(x)?x*(s0+ds*(i+1)):0;
      this.panner.panInto(this.demoX[i],this.demoY[i],p);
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
    this.settledX[t]=NaN;
    return true;
  }
}
