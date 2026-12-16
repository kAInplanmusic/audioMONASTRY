import {describe,it,expect} from 'vitest';
import {createVirtualSpatialOutputRing,VirtualSpatialOutputWriter,VSO_BLOCK,VSO_CROSSOVER_HZ,
  virtualSpatialOutputLayout} from '../src/core/spatial/v2/virtualSpatialOutput';
import {defaultSubAssignment,Lr4Filter,lr4Response,subAssignmentForPlan} from '../src/core/spatial/v2/bassManagement';
import {roomMonitorPlan} from '../src/core/spatial/v2/roomMonitorPlan';
import {assignSpatialOutputChannels} from '../src/core/spatial/v2/channelMapping';
import {DEFAULT_ROOM_SETUP} from '../src/core/spatial/v2/roomSetup';

/**
 * SP-P1-03 (16+2 isolierte Puffer, explizites Layout) und SP-P1-05
 * (LR4-Crossover, zwei getrennte Subs, Satelliten-Hochpass, Summe phasen- und
 * pegelneutral; Frequenzgang/Phase/Headroom). Rein virtuell/simuliert.
 */
const SR=48000;
const BLOCKS=96; // 12288 Samples Impulsantwort (LR4 bei 80 Hz klingt < 0,1 s ab)
const db=(x:number)=>20*Math.log10(x);
function dft(x:Float32Array|Float64Array,hz:number,sr=SR){
  let re=0,im=0;const w=2*Math.PI*hz/sr;
  for(let n=0;n<x.length;n++){re+=x[n]*Math.cos(w*n);im-=x[n]*Math.sin(w*n);}
  return {re,im,mag:Math.hypot(re,im),ph:Math.atan2(im,re)};
}
const wrap=(p:number)=>{while(p>Math.PI)p-=2*Math.PI;while(p<-Math.PI)p+=2*Math.PI;return p;};

function writer(sats:number,subs:number,sr=SR){
  const ring=createVirtualSpatialOutputRing(sats,subs,sr,true);
  const w=new VirtualSpatialOutputWriter(ring);
  w.reset();
  return w;
}
/** Impulsantwort aller Gerätekanäle für einen Impuls auf Busskanal `ch`. */
function impulseResponse(w:VirtualSpatialOutputWriter,ch:number,blocks=BLOCKS){
  const ir=Array.from({length:w.deviceChannels},()=>new Float64Array(blocks*VSO_BLOCK));
  const inp=Array.from({length:w.satellites},()=>new Float32Array(VSO_BLOCK));
  for(let b=0;b<blocks;b++){
    inp[ch].fill(0);if(b===0)inp[ch][0]=1;
    w.process(inp,(b+1)*VSO_BLOCK);
    for(let d=0;d<w.deviceChannels;d++)ir[d].set(w.device[d],b*VSO_BLOCK);
  }
  return ir;
}

describe('SP-P1-03 · N-Kanal-Matrix 16+2, explizites Layout, isolierte Puffer',()=>{
  it('Layout benennt Gerätekanäle SAT01..SAT16, SUB01, SUB02',()=>{
    const l=virtualSpatialOutputLayout(16,2);
    expect(l.length).toBe(18);
    expect(l[0]).toEqual({device:0,label:'SAT01',role:'satellite'});
    expect(l[15].label).toBe('SAT16');
    expect(l.slice(16).map((c)=>[c.device,c.label])).toEqual([[16,'SUB01'],[17,'SUB02']]);
  });
  it('jeder der 18 Gerätekanäle hat einen eigenen Puffer',()=>{
    const w=writer(16,2);
    expect(new Set(w.device).size).toBe(18);
    expect(new Set(w.device.map((d)=>d.buffer)).size).toBe(18);
  });
  it('Impuls auf Busskanal i erscheint nur auf SAT i und dessen Sub; alles andere exakt 0',()=>{
    const assign=defaultSubAssignment(16,2);
    for(let ch=0;ch<16;ch++){
      const w=writer(16,2);
      const ir=impulseResponse(w,ch,8);
      for(let d=0;d<16;d++){
        const e=ir[d].reduce((a,x)=>a+x*x,0);
        if(d===ch)expect(e).toBeGreaterThan(0.1);else expect(e).toBe(0);
      }
      const mine=16+assign[ch],other=16+(1-assign[ch]);
      expect(ir[mine].some((x)=>x!==0)).toBe(true);
      expect(ir[other].every((x)=>x===0)).toBe(true);
    }
  });
  it('Routing permutiert ohne Summierung (Kanal-ID)',()=>{
    const w=writer(16,0);
    const map=Array.from({length:16},(_,i)=>15-i);
    w.setRouting(map);
    const inp=Array.from({length:16},(_,c)=>new Float32Array(VSO_BLOCK).fill((c+1)/100));
    w.process(inp,128);
    for(let c=0;c<16;c++)expect(w.device[15-c][5]).toBeCloseTo((c+1)/100,6);
  });
});

describe('SP-P1-05 · LR4-Crossover und zwei getrennte Subs',()=>{
  it('Übertragungsfunktion: beide Zweige −6,02 dB bei fc, phasengleich, 24 dB/Okt.',()=>{
    const fc=VSO_CROSSOVER_HZ;
    const lp=lr4Response(SR,'lowpass',fc),hp=lr4Response(SR,'highpass',fc);
    expect(db(Math.hypot(lp.re,lp.im))).toBeCloseTo(-6.02,1);
    expect(db(Math.hypot(hp.re,hp.im))).toBeCloseTo(-6.02,1);
    for(const f of [20,40,80,160,320,1000,5000]){
      const a=lr4Response(SR,'lowpass',f),b=lr4Response(SR,'highpass',f);
      expect(Math.abs(wrap(Math.atan2(a.im,a.re)-Math.atan2(b.im,b.re)))).toBeLessThan(1e-6);
      expect(Math.abs(db(Math.hypot(a.re+b.re,a.im+b.im)))).toBeLessThan(0.01);
    }
    // Zwei Oktaven über fc: Tiefpass ≈ −48 dB; zwei Oktaven darunter: Hochpass ≈ −48 dB.
    const lp4=lr4Response(SR,'lowpass',4*fc),hp4=lr4Response(SR,'highpass',fc/4);
    expect(db(Math.hypot(lp4.re,lp4.im))).toBeLessThan(-44);
    expect(db(Math.hypot(hp4.re,hp4.im))).toBeLessThan(-44);
  });
  it('gemessen am Ausgang: SAT + SUB summiert flach (±0,05 dB), gleiche Phase für jeden Satelliten',(  )=>{
    const w0=writer(16,2),w1=writer(16,2);
    const ir0=impulseResponse(w0,0),ir5=impulseResponse(w1,12);
    const a0=defaultSubAssignment(16,2);
    const sum=(ir:Float64Array[],ch:number)=>ir[ch].map((x,i)=>x+ir[16+a0[ch]][i]);
    const s0=sum(ir0,0),s5=sum(ir5,12);
    for(const f of [30,60,80,100,200,1000,4000,12000]){
      const r=dft(s0,f),q=dft(s5,f);
      expect(Math.abs(db(r.mag))).toBeLessThan(0.05);
      expect(Math.abs(wrap(r.ph-q.ph))).toBeLessThan(1e-4);
      // Sat-Hochpass und Sub-Tiefpass phasengleich (Differenz ~0 oder ±2π).
      const hp=dft(ir0[0],f),lp=dft(ir0[16+a0[0]],f);
      if(hp.mag>1e-3&&lp.mag>1e-3)expect(Math.abs(wrap(hp.ph-lp.ph))).toBeLessThan(1e-3);
    }
    // Satellit hat Hochpass: 20 Hz deutlich gedämpft; Sub-Tiefpass bei 1 kHz praktisch weg.
    expect(db(dft(ir0[0],20).mag)).toBeLessThan(-30);
    expect(db(dft(ir0[16+a0[0]],1000).mag)).toBeLessThan(-80);
  });
  it('Headroom: Sub-Spitze ≤ Summe der Beträge seiner Satelliten; paarweises Panning ≤ √2',()=>{
    const w=writer(16,2);
    const g=Math.SQRT1_2; // Energie-normiertes Paar (VBAP/Constant-Power) bei 45°
    const inp=Array.from({length:16},()=>new Float32Array(VSO_BLOCK));
    let subPeak=0,satPeak=0;
    for(let b=0;b<400;b++){
      for(let i=0;i<VSO_BLOCK;i++){
        const x=Math.sin(2*Math.PI*40*(b*VSO_BLOCK+i)/SR);
        inp[2][i]=x*g;inp[3][i]=x*g;
      }
      w.process(inp,(b+1)*VSO_BLOCK);
      if(b>100){for(let d=16;d<18;d++)for(const x of w.device[d])subPeak=Math.max(subPeak,Math.abs(x));
        for(let d=0;d<16;d++)for(const x of w.device[d])satPeak=Math.max(satPeak,Math.abs(x));}
    }
    expect(subPeak).toBeLessThanOrEqual(Math.SQRT2+1e-3);
    expect(subPeak).toBeGreaterThan(1.2); // 40 Hz liegt im Sub: Paar summiert kohärent
    expect(satPeak).toBeLessThan(0.15); // 40 Hz ist für die Satelliten ein Oktave unter fc
    for(const d of w.device)expect(d.every(Number.isFinite)).toBe(true);
  });
  it('Sub-Zuordnung nach Raumplan: jeder Satellit am nächsten Sub, beide Subs belegt',()=>{
    const p=roomMonitorPlan({...DEFAULT_ROOM_SETUP,satellites:16,subs:2})!;
    const a=subAssignmentForPlan(assignSpatialOutputChannels(p.plan));
    expect(a.length).toBe(16);
    expect(new Set(a)).toEqual(new Set([0,1]));
    const w=writer(16,2);w.setSubAssignment(a);
    const ir=impulseResponse(w,5,4);
    expect(ir[16+a[5]].some((x)=>x!==0)).toBe(true);
    expect(ir[16+(1-a[5])].every((x)=>x===0)).toBe(true);
  });
  it('ohne Subs: kein Crossover, Satelliten vollbandig und bitgleich',()=>{
    const w=writer(16,0);
    const inp=Array.from({length:16},(_,c)=>new Float32Array(VSO_BLOCK).fill((c+1)/100));
    w.process(inp,128);
    for(let c=0;c<16;c++)expect(Array.from(w.device[c])).toEqual(Array.from(w.logical[c]));
  });
  it('Filter ist abtastratenrichtig (44,1/96/192 kHz: −6 dB bei fc)',()=>{
    for(const sr of [44100,96000,192000]){
      const lp=lr4Response(sr,'lowpass',80);
      expect(db(Math.hypot(lp.re,lp.im))).toBeCloseTo(-6.02,1);
      const f=new Lr4Filter(sr,'lowpass');const x=new Float32Array(4096);x[0]=1;f.process(x,x);
      expect(x.every(Number.isFinite)).toBe(true);
    }
  });
});
