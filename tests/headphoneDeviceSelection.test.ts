import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {planClubSpeakers} from '../src/core/spatial/v2/clubPlanner';
import type {V2LiveSink} from '../src/core/audio/backends/V2LiveSink';

const fakeMonitor={
 connectHeadphones:vi.fn(),disconnectHeadphones:vi.fn(),dispose:vi.fn(),
 attachMeterBridge:vi.fn(),startVirtualOutput:vi.fn(),setHeadYaw:vi.fn(),setHeadphoneVolume:vi.fn(),setMonitorRoom:vi.fn(),setBinaural:vi.fn(),
};
vi.mock('../src/audio/spatial/localBinauralMonitor',()=>({LocalBinauralMonitor:{create:vi.fn(async()=>fakeMonitor)}}));
vi.mock('../src/audio/spatial/connectLocalV2SpatialPcm',()=>({connectLocalV2SpatialPcm:vi.fn(async()=>({}))}));
const live=new Set<object>();
const deviceCreate=vi.fn(async(_ctx:unknown,id:string)=>{
 if(id==='broken')throw new Error('NotAllowedError');
 const d={id,destination:{context:sharedCtx,kind:'headphone-dest'},dispose:vi.fn(()=>{live.delete(d);})};
 live.add(d);
 return d;
});
vi.mock('../src/audio/spatial/localHeadphoneDevice',()=>({LocalHeadphoneDevice:{create:(c:unknown,id:string)=>deviceCreate(c,id)}}));
vi.mock('../src/core/audio/compat/nativeAudioKit',()=>({context:{rawContext:null}}));
vi.mock('../src/utils/audioDeviceManager',()=>({audioDeviceManager:{currentOutput:''}}));

// eslint-disable-next-line no-var
var sharedCtx:{sampleRate:number;state:string;destination:unknown;createGain:ReturnType<typeof vi.fn>};

import {LocalV2SpatialMonitorController} from '../src/audio/spatial/localV2SpatialMonitorController';
import * as sel from '../src/audio/spatial/headphoneDeviceSelection';
import {headphoneCueSink,sinkWarningType,type SinkWarningSink} from '../src/components/AudioSinkWarning';

type DevInfo={kind:string;deviceId:string;label:string};
function installBrowser(devices:DevInfo[],withSinkId=true){
 const handlers=new Set<()=>void>();
 const md={
  enumerateDevices:vi.fn(async()=>devices.map((d)=>({...d,groupId:'',toJSON(){return d;}}))),
  addEventListener:vi.fn((_t:string,h:()=>void)=>handlers.add(h)),
  removeEventListener:vi.fn((_t:string,h:()=>void)=>handlers.delete(h)),
 };
 vi.stubGlobal('navigator',{mediaDevices:md});
 const proto:Record<string,unknown>={};
 if(withSinkId)proto.setSinkId=()=>Promise.resolve();
 vi.stubGlobal('HTMLMediaElement',{prototype:proto});
 return {md,fire:async()=>{for(const h of handlers)h();await new Promise((r)=>setTimeout(r,0));},handlers};
}

describe('Kopfhörer-Geräteauswahl (TODO 5.2/G7)',()=>{
 beforeEach(()=>{sel.resetHeadphoneSelectionForTests();vi.clearAllMocks();live.clear();});
 afterEach(()=>{sel.resetHeadphoneSelectionForTests();vi.unstubAllGlobals();});

 it('listet nur echte Ausgabegeräte und prüft setSinkId',async()=>{
  installBrowser([
   {kind:'audiooutput',deviceId:'default',label:'Standard'},
   {kind:'audiooutput',deviceId:'hp1',label:'Sony WF-1000XM4'},
   {kind:'audiooutput',deviceId:'hp2',label:''},
   {kind:'audioinput',deviceId:'mic',label:'Mikro'},
  ]);
  expect(sel.supportsAudioOutputSelection()).toBe(true);
  await sel.refreshHeadphoneOutputs();
  const s=sel.getHeadphoneSelection();
  expect(s.supported).toBe(true);
  expect(s.devices).toEqual([{deviceId:'hp1',label:'Sony WF-1000XM4'},{deviceId:'hp2',label:'Ausgabegerät 1'}]);
 });

 it('meldet ehrlich, wenn der Browser kein setSinkId kann',async()=>{
  installBrowser([{kind:'audiooutput',deviceId:'hp1',label:'HP'}],false);
  expect(sel.supportsAudioOutputSelection()).toBe(false);
  await sel.refreshHeadphoneOutputs();
  expect(sel.getHeadphoneSelection()).toMatchObject({supported:false,devices:[],selectedId:null});
  sel.selectHeadphoneOutput('hp1');
  expect(sel.getHeadphoneSelection().selectedId).toBeNull();
 });

 it('fällt bei verschwundenem Gerät auf Standard zurück, mit Hinweis',async()=>{
  const devices=[{kind:'audiooutput',deviceId:'hp1',label:'HP'}];
  const b=installBrowser(devices);
  const unwatch=sel.watchHeadphoneOutputs();
  await new Promise((r)=>setTimeout(r,0));
  sel.selectHeadphoneOutput('hp1');
  expect(sel.getHeadphoneSelection().selectedId).toBe('hp1');
  devices.length=0;
  await b.fire();
  const s=sel.getHeadphoneSelection();
  expect(s.selectedId).toBeNull();
  expect(s.notice).toMatch(/nicht mehr verfügbar/);
  unwatch();
  expect(b.handlers.size).toBe(0);
 });
});

describe('Routing des Binaural-Monitors auf das eigene Gerät',()=>{
 const plan=planClubSpeakers({widthM:8,depthM:8,satellites:12});
 let sink:V2LiveSink;
 let dryInsert:ReturnType<typeof vi.fn>;
 beforeEach(()=>{
  vi.clearAllMocks();live.clear();
  sharedCtx={sampleRate:48000,state:'running',destination:null,createGain:vi.fn()};
  sharedCtx.destination={context:sharedCtx,kind:'main-dest'};
  sharedCtx.createGain.mockImplementation(()=>({gain:{value:1},connect:vi.fn(),disconnect:vi.fn(),context:sharedCtx}));
  dryInsert=vi.fn().mockReturnValue(true);
  sink={isConnected:true,getAudioContext:()=>sharedCtx,setLocalMonitorInsert:dryInsert,
   detachSpatialPcmTransport:vi.fn()} as unknown as V2LiveSink;
 });

 it('legt 🎧 3D auf das Gerät, Main-Monitor bleibt auf ctx.destination',async()=>{
  const c=new LocalV2SpatialMonitorController(sink);
  const r=await c.startPreferred(plan,'hp1');
  expect(r).toEqual({deviceId:'hp1'});
  expect(c.outputDeviceId).toBe('hp1');
  const target=fakeMonitor.connectHeadphones.mock.calls[0][0];
  expect(target.kind).toBe('headphone-dest');
  // Main-Pfad: Dry-Unterdrückung hängt weiterhin am gemeinsamen Ausgang, kein Gerätewechsel des Context.
  const silence=dryInsert.mock.calls[0][0];
  expect(silence.connect).toHaveBeenCalledWith(sharedCtx.destination);
  expect((sharedCtx as unknown as {setSinkId?:unknown}).setSinkId).toBeUndefined();
  c.stop();
  expect(c.outputDeviceId).toBeNull();
  expect(live.size).toBe(0);
 });

 it('ohne Auswahl bleibt alles auf dem Standardausgang',async()=>{
  const c=new LocalV2SpatialMonitorController(sink);
  expect(await c.startPreferred(plan,null)).toEqual({deviceId:null});
  expect(deviceCreate).not.toHaveBeenCalled();
  expect(fakeMonitor.connectHeadphones.mock.calls[0][0]).toBe(sharedCtx.destination);
  c.stop();
 });

 it('fällt bei Geräte-Fehler sauber auf Standard zurück',async()=>{
  const c=new LocalV2SpatialMonitorController(sink);
  const r=await c.startPreferred(plan,'broken');
  expect(r.deviceId).toBeNull();
  expect(r.fallbackError).toMatch(/NotAllowedError/);
  expect(c.isActive).toBe(true);
  expect(fakeMonitor.connectHeadphones).toHaveBeenLastCalledWith(sharedCtx.destination);
  sel.failHeadphoneOutput(r.fallbackError!);
  expect(sel.getHeadphoneSelection()).toMatchObject({selectedId:null,activeId:null});
  c.stop();
 });

 it('50× Umschalten Gerät/Standard ohne Wachstum (Audio-Elemente, Monitore)',async()=>{
  const c=new LocalV2SpatialMonitorController(sink);
  for(let i=0;i<50;i++){
   await c.startPreferred(plan,i%2?null:`hp${i%3}`);
   expect(live.size).toBeLessThanOrEqual(1);
  }
  c.stop();
  expect(live.size).toBe(0);
  const created=fakeMonitor.connectHeadphones.mock.calls.length;
  expect(fakeMonitor.dispose.mock.calls.length).toBeGreaterThanOrEqual(created);
  expect(dryInsert).toHaveBeenLastCalledWith(null);
 });
});

describe('G7: Warnung erhält das Kopfhörergerät als cueSink',()=>{
 it('meldet Taktdrift bei eigenem Gerät im selben Context',()=>{
  const ctx={state:'running'} as AudioContext;
  const main:SinkWarningSink={getAudioContext:()=>ctx,isConnected:true,getId:()=>'default'};
  expect(sinkWarningType(main,headphoneCueSink(ctx,'hp1'))).toBe('clockDrift');
  expect(sinkWarningType(main,undefined)).toBeNull();
  // Gleiches Gerät wie Main: keine Drift.
  expect(sinkWarningType(main,headphoneCueSink(ctx,'default'))).toBeNull();
 });
});
