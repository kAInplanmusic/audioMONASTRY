import {describe,it,expect,vi} from 'vitest';
import {BinauralHrirConvolver,StereoPeakLimiter,ComplexFft} from '../src/core/spatial/v2/hrir/binauralHrirConvolver';
import {loadKemarHrirSet,hrirForAzimuthInto,decodeBase64} from '../src/core/spatial/v2/hrir/hrirSet';
import {planClubSpeakers} from '../src/core/spatial/v2/clubPlanner';
import {VirtualBinauralRenderer} from '../src/core/spatial/v2/virtualBinauralRenderer';
import {assignSpatialOutputChannels} from '../src/core/spatial/v2/channelMapping';
import {VirtualBinauralMonitorProcessor} from '../src/audio/worklets/virtualBinauralMonitorProcessor';

const energy=(x:Float32Array)=>x.reduce((a,v)=>a+v*v,0);
const onset=(x:Float32Array)=>{const m=Math.max(...x.map(Math.abs));return x.findIndex(v=>Math.abs(v)>0.2*m);};

function render(conv:BinauralHrirConvolver,channel:number,signal:Float32Array){
  const B=conv.blockSize,L=new Float32Array(signal.length),R=new Float32Array(signal.length);
  const ins=Array.from({length:conv.channels},()=>new Float32Array(B));
  for(let o=0;o<signal.length;o+=B){
    ins[channel].set(signal.subarray(o,o+B));
    const [l,r]=conv.process(ins);L.set(l,o);R.set(r,o);
  }
  return [L,R];
}
function single(channels:number,az:number,sr=48000,B=128){
  const conv=new BinauralHrirConvolver(channels,sr,B);
  const a=new Array(channels).fill(0),g=new Array(channels).fill(0);a[0]=az;g[0]=1;
  conv.setDirections(a,g,true);return conv;
}

describe('KEMAR HRIR-Asset',()=>{
  it('dekodiert 48/96 kHz mit 128/256 Taps, endlich, Diffusfeld-Leistung ≈ 1',()=>{
    for(const [sr,taps] of [[48000,128],[96000,256]]){
      const set=loadKemarHrirSet(sr);
      expect(set.taps).toBe(taps);expect(set.kernels.length).toBe(37);
      let e=0,w=0;set.kernels.forEach(([l,r],i)=>{const k=i===0||i===36?1:2;e+=k*(energy(l)+energy(r))/2;w+=k;});
      expect(e/w).toBeCloseTo(1,2);
      expect(set.kernels.every(([l,r])=>l.every(Number.isFinite)&&r.every(Number.isFinite))).toBe(true);
    }
  });
  it('0° ist symmetrisch, andere Raten werden abgeleitet',()=>{
    const [l,r]=loadKemarHrirSet(48000).kernels[0];
    expect(Array.from(l)).toEqual(Array.from(r));
    const s44=loadKemarHrirSet(44100);expect(s44.taps).toBe(Math.ceil(256*44100/96000));
    expect(decodeBase64('AQID').join()).toBe('1,2,3');
  });
  it('Interpolation: Messrichtungen exakt, Zwischenwert linear, links gespiegelt',()=>{
    const set=loadKemarHrirSet(48000),L=new Float32Array(128),R=new Float32Array(128),L2=new Float32Array(128),R2=new Float32Array(128);
    hrirForAzimuthInto(set,30,L,R);expect(Array.from(L)).toEqual(Array.from(set.kernels[6][0]));
    hrirForAzimuthInto(set,-30,L2,R2);expect(Array.from(L2)).toEqual(Array.from(R));expect(Array.from(R2)).toEqual(Array.from(L));
    hrirForAzimuthInto(set,32.5,L,R);
    for(let n=0;n<128;n++)expect(L[n]).toBeCloseTo((set.kernels[6][0][n]+set.kernels[7][0][n])/2,6);
  });
});

describe('BinauralHrirConvolver',()=>{
  it('FFT-Rundlauf',()=>{
    const f=new ComplexFft(256),re=new Float64Array(256).map((_,i)=>Math.sin(i)),im=new Float64Array(256),ref=re.slice();
    f.transform(re,im);f.transform(re,im,true);for(let i=0;i<256;i++)expect(re[i]/256).toBeCloseTo(ref[i],10);
  });
  it('Impulsantwort = bekannter HRIR-Kern (bitnah) für 48/96 kHz und B 128–512',()=>{
    for(const [sr,B] of [[48000,128],[48000,256],[48000,512],[96000,128],[96000,512]]){
      const conv=single(12,30,sr,B),set=loadKemarHrirSet(sr);
      const imp=new Float32Array(2*Math.max(B,set.taps));imp[0]=1;
      const [L,R]=render(conv,0,imp);
      const [kl,kr]=set.kernels[6];
      for(let n=0;n<set.taps;n++){expect(Math.abs(L[n]-kl[n])).toBeLessThan(1e-6);expect(Math.abs(R[n]-kr[n])).toBeLessThan(1e-6);}
      for(let n=set.taps;n<L.length;n++)expect(Math.abs(L[n])+Math.abs(R[n])).toBeLessThan(1e-6);
    }
  });
  it('entspricht direkter FIR-Faltung mit Zufallssignal',()=>{
    const conv=single(16,-75),set=loadKemarHrirSet(48000),kl=new Float32Array(128),kr=new Float32Array(128);
    hrirForAzimuthInto(set,-75,kl,kr);
    let seed=1;const x=new Float32Array(1024).map(()=>((seed=(seed*16807)%2147483647)/2147483647)*2-1);
    const [L,R]=render(conv,0,x);
    for(let n=0;n<1024;n+=37){let a=0,b=0;for(let k=0;k<128&&k<=n;k++){a+=kl[k]*x[n-k];b+=kr[k]*x[n-k];}
      expect(Math.abs(L[n]-a)).toBeLessThan(1e-5);expect(Math.abs(R[n]-b)).toBeLessThan(1e-5);}
  });
  it('vorn/rechts/hinten/links: ILD- und ITD-Vorzeichen korrekt, keine Kanalvertauschung',()=>{
    const imp=new Float32Array(256);imp[0]=1;
    const [fl,fr]=render(single(12,0),0,imp);expect(energy(fl)).toBeCloseTo(energy(fr),6);
    const [bl,br]=render(single(12,180),0,imp);expect(energy(bl)).toBeCloseTo(energy(br),6);
    const [rl,rr]=render(single(12,90),0,imp);
    expect(energy(rr)).toBeGreaterThan(4*energy(rl));expect(onset(rr)).toBeLessThan(onset(rl));
    const [ll,lr]=render(single(12,-90),0,imp);
    expect(energy(ll)).toBeGreaterThan(4*energy(lr));expect(onset(ll)).toBeLessThan(onset(lr));
    // Kanal 5 statt 0: Kanalzuordnung bleibt erhalten.
    const conv=new BinauralHrirConvolver(12,48000,128),a=new Array(12).fill(0),g=new Array(12).fill(0);a[5]=90;g[5]=1;
    conv.setDirections(a,g,true);const [c0l]=render(conv,0,imp);expect(energy(c0l)).toBe(0);
    const [c5l,c5r]=render(conv,5,imp);expect(energy(c5r)).toBeGreaterThan(energy(c5l));
  });
  it('Richtungswechsel klickfrei (Überblendung), keine NaN, NaN-Eingang wird 0',()=>{
    const conv=single(24,-90),B=128,ins=Array.from({length:24},()=>new Float32Array(B));
    let ph=0,maxStep=0,prev=0,steady=0;
    for(let blk=0;blk<200;blk++){
      for(let n=0;n<B;n++)ins[0][n]=0.5*Math.sin((ph++)*2*Math.PI*220/48000);
      if(blk===80){const a=new Array(24).fill(0),g=new Array(24).fill(0);a[0]=90;g[0]=1;conv.setDirections(a,g);}
      const [l]=conv.process(ins);
      for(let n=0;n<B;n++){const d=Math.abs(l[n]-prev);prev=l[n];if(blk>20&&blk<80)steady=Math.max(steady,d);if(blk>=80)maxStep=Math.max(maxStep,d);expect(Number.isFinite(l[n])).toBe(true);}
    }
    expect(maxStep).toBeLessThan(steady*1.5+1e-6);
    expect(conv.settled).toBe(true);
    ins[0].fill(Number.NaN);const [l,r]=conv.process(ins);expect([...l,...r].every(Number.isFinite)).toBe(true);
  });
  it('12/16/24/32 Kanäle × Blockgrößen 128–512 ohne NaN, ungültige Formen abgelehnt',()=>{
    for(const ch of [12,16,24,32])for(const B of [128,256,512]){
      const conv=new BinauralHrirConvolver(ch,48000,B);
      conv.setDirections(Array.from({length:ch},(_,i)=>i*360/ch),new Array(ch).fill(1/Math.sqrt(ch)),true);
      const ins=Array.from({length:ch},(_,c)=>new Float32Array(B).map((_,n)=>Math.sin(n+c)));
      for(let i=0;i<4;i++){const [l,r]=conv.process(ins);expect([...l,...r].every(Number.isFinite)).toBe(true);}
    }
    expect(()=>new BinauralHrirConvolver(10,48000)).toThrow();
    expect(()=>new BinauralHrirConvolver(12,48000,100)).toThrow();
  });
  it('kein Wachstum: Puffer bleiben dieselben über viele Blöcke, Wechsel und Resets',()=>{
    const conv=single(32,0),ins=Array.from({length:32},()=>new Float32Array(128).fill(0.1));
    const out=conv.output;
    for(let i=0;i<500;i++){
      if(i%25===0)conv.setDirections(new Array(32).fill(i%360),new Array(32).fill(0.1));
      if(i%100===0)conv.reset();
      expect(conv.process(ins)).toBe(out);
    }
  });
});

describe('StereoPeakLimiter',()=>{
  it('begrenzt auf Schwelle, Bild bleibt, NaN ⇒ 0',()=>{
    const lim=new StereoPeakLimiter(48000),l=new Float32Array(128).fill(4),r=new Float32Array(128).fill(2);r[3]=Number.NaN;
    lim.process(l,r);
    expect(Math.max(...l.map(Math.abs))).toBeLessThanOrEqual(0.891);expect(r[3]).toBe(0);
    expect(l[10]/r[10]).toBeCloseTo(2,5);
  });
});

describe('Monitor-Worklet mit Binaural-Schalter',()=>{
  function setup(n=16){
    (globalThis as any).sampleRate=48000;
    const p=new VirtualBinauralMonitorProcessor();const report=vi.fn();p.port.postMessage=report;
    const plan=planClubSpeakers({widthM:8,depthM:8,satellites:n as 12|16|24|32});
    p.port.onmessage?.({data:{type:'configure',plan}} as MessageEvent);
    return {p,plan,report};
  }
  const msg=(p:any,data:any)=>p.port.onmessage?.({data} as MessageEvent);
  it('Bypass (Standard) ist bitgleich zum bisherigen Stereo-Renderer',()=>{
    const prior=(globalThis as any).sampleRate;
    try{
      const {p,plan}=setup(16);
      const ref=new VirtualBinauralRenderer(assignSpatialOutputChannels(plan),48000,128);
      for(let b=0;b<20;b++){
        const ins=Array.from({length:16},(_,c)=>[new Float32Array(128).map((_,n)=>Math.sin((b*128+n)*(c+1)*0.01))]);
        const out=[[new Float32Array(128),new Float32Array(128)]];
        p.process(ins,out);const [l,r]=ref.process(ins.map(x=>x[0]));
        expect(Array.from(out[0][0])).toEqual(Array.from(l));expect(Array.from(out[0][1])).toEqual(Array.from(r));
      }
    }finally{(globalThis as any).sampleRate=prior;}
  });
  it('An/Aus blendet klickfrei über, Lautstärke 0 ⇒ Stille, Aus ⇒ wieder Bypass',()=>{
    const prior=(globalThis as any).sampleRate;
    try{
      const {p,report}=setup(12);
      const ins=Array.from({length:12},()=>[new Float32Array(128)]);
      const out=[[new Float32Array(128),new Float32Array(128)]];
      let ph=0,prev=0,maxStep=0;
      const run=(blocks:number)=>{for(let b=0;b<blocks;b++){
        for(const x of ins)for(let n=0;n<128;n++)x[0][n]=0.3*Math.sin((ph+n)*2*Math.PI*200/48000);ph+=128;
        p.process(ins,out);
        for(const v of out[0][0]){expect(Number.isFinite(v)).toBe(true);maxStep=Math.max(maxStep,Math.abs(v-prev));prev=v;}
      }};
      run(10);const base=maxStep;
      msg(p,{type:'binaural',enabled:true});expect(report).toHaveBeenCalledWith({type:'binaural-state',enabled:true});
      run(30);msg(p,{type:'head-yaw',degrees:90});run(30);
      expect(maxStep).toBeLessThan(base*4+0.02);
      msg(p,{type:'headphone-volume',gain:0});run(10);
      expect(out[0][0].every(v=>v===0)&&out[0][1].every(v=>v===0)).toBe(true);
      msg(p,{type:'binaural',enabled:false});run(20);
      expect(out[0][0].some(v=>v!==0)).toBe(true);
    }finally{(globalThis as any).sampleRate=prior;}
  });
});
