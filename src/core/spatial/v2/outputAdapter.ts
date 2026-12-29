/**
 * Hardware-agnostic spatial output contract.
 * No AudioWorklet, browser or USB-specific assumptions leak into DSP.
 * An adapter is activated only after explicit channel and clock validation.
 *
 * Ablauf je Gerät (TODO 5.4): `probe` → `negotiateSpatialOutput` → `open` → `write`/`stats` → `close`.
 * Alles fail-closed: was das Gerät nicht belegt, wird abgelehnt – nie abgemischt, umgerechnet oder umgeleitet.
 */
type SpatialOutputTransport='virtual'|'webaudio'|'alsa'|'pipewire'|'network'|'custom';
type SpatialSampleFormat='f32'|'s24'|'s32';
export type SpatialChannelCount=12|16|24|32;
export interface SpatialOutputCapabilities {
  id:string;
  label:string;
  transport:SpatialOutputTransport;
  maxDiscreteChannels:number;
  supportedSampleRates:readonly number[];
  sampleFormats:readonly SpatialSampleFormat[];
  supportsExclusive:boolean;
  clockDomain:string;
  /** Netzwerkgeräte (AES67/Dante/AVB): nur mit nachgewiesen eingerasteter Uhr nutzbar. */
  clockLocked?:boolean;
  online:boolean;
}
export interface SpatialOutputConfig {
  logicalChannels:SpatialChannelCount;
  /** Eigene Sub-Kanäle hinter den Satelliten (SUB01..); Standard 0. */
  subs?:0|1|2;
  sampleRate:number;
  blockSize:number;
  /** Zero-based hardware channel: erst alle Satelliten, dann die Subs. */
  channelMap:readonly number[];
  deviceId:string;
  /** Ausgehandeltes Format am Gerät; Standard f32. */
  format?:SpatialSampleFormat;
}
/** Messwerte des laufenden Ausgangs; `null` = kann dieser Adapter nicht messen. */
export interface SpatialOutputStats {
  blocks:number;
  /** Lücken in der Ausgabe (Block kam zu spät). */
  underruns:number;
  latencyMs:number|null;
  /** Am Gerät schon eingereihter Vorrat; Regelgröße des Taktausgleichs. Fehlt = nicht messbar. */
  queuedMs?:number|null;
  /** Spitzenwert je logischem Kanal des letzten Blocks. */
  peaks:readonly number[];
}
export interface SpatialOutputAdapter {
  readonly transport:SpatialOutputTransport;
  probe():Promise<SpatialOutputCapabilities[]>;
  open(config:SpatialOutputConfig):Promise<void>;
  /** Exactly one block, planar Float32Array samples, one per logical channel (satellites, then subs). */
  write(block:readonly Float32Array[]):Promise<void>;
  stats():SpatialOutputStats;
  close():Promise<void>;
}
export const spatialOutputWidth=(c:Pick<SpatialOutputConfig,'logicalChannels'|'subs'>):number=>c.logicalChannels+(c.subs??0);
export function validateSpatialOutput(config:SpatialOutputConfig,cap:SpatialOutputCapabilities):void {
  if(!cap.online||cap.id!==config.deviceId)throw new Error('Device unavailable/mismatched');
  if(![12,16,24,32].includes(config.logicalChannels))throw new Error('Invalid satellite count');
  if(!Number.isSafeInteger(config.blockSize)||config.blockSize<16||config.blockSize>8192)
    throw new Error('Invalid block size');
  if(!cap.supportedSampleRates.includes(config.sampleRate))throw new Error('Unsupported sample rate');
  if(!cap.sampleFormats.includes(config.format??'f32'))throw new Error('Unsupported sample format');
  if(cap.transport==='network'&&cap.clockLocked!==true)throw new Error('Network clock not locked');
  if(![0,1,2].includes(config.subs??0))throw new Error('Invalid subwoofer count');
  if(config.channelMap.length!==spatialOutputWidth(config))throw new Error('Incomplete channel map');
  const unique=new Set<number>();
  for(const ch of config.channelMap){
    if(!Number.isSafeInteger(ch)||ch<0||ch>=cap.maxDiscreteChannels||unique.has(ch))
      throw new Error('Invalid or colliding output channel');
    unique.add(ch);
  }
}
/**
 * Wunsch des Nutzers gegen die gemeldeten Fähigkeiten halten. Rate, Kanalzahl und
 * Zuordnung gelten genau so oder gar nicht; nur das Zahlenformat wird gewählt
 * (f32 vor s32 vor s24, 24 Bit ist die Untergrenze).
 */
export function negotiateSpatialOutput(request:Omit<SpatialOutputConfig,'channelMap'|'format'>&{
  channelMap:readonly (number|null)[]},cap:SpatialOutputCapabilities):SpatialOutputConfig{
  const width=spatialOutputWidth(request);
  if(cap.maxDiscreteChannels<width)
    throw new Error(`Device has ${cap.maxDiscreteChannels} of ${width} required channels`);
  const format=(['f32','s32','s24'] as const).find(f=>cap.sampleFormats.includes(f));
  if(!format)throw new Error('Unsupported sample format');
  if(request.channelMap.some(c=>c===null))throw new Error('Incomplete channel map');
  const config:SpatialOutputConfig={...request,channelMap:request.channelMap.map(c=>c as number),format};
  validateSpatialOutput(config,cap);
  return config;
}
/** Eingangsprüfung für jeden Adapter; liefert die Spitzenwerte je Kanal. */
export function checkSpatialBlock(block:readonly Float32Array[],config:SpatialOutputConfig):number[]{
  if(block.length!==spatialOutputWidth(config)||block.some(ch=>ch.length!==config.blockSize))
    throw new Error('Invalid PCM frame dimensions');
  return block.map(ch=>{
    let peak=0;
    for(let i=0;i<ch.length;i++){
      if(!Number.isFinite(ch[i]))throw new Error('Nonfinite PCM sample');
      peak=Math.max(peak,Math.abs(ch[i]));
    }
    return peak;
  });
}
export function createIdentitySpatialOutputMap(channels:SpatialChannelCount):number[]{
  return Array.from({length:channels},(_,i)=>i);
}
export class VirtualOutputAdapter implements SpatialOutputAdapter {
  readonly transport='virtual' as const;
  private active:SpatialOutputConfig|null=null;
  private sequence=0;
  private peaks:number[]=[];
  private readonly id:string;
  private lastBlock:Float32Array[]=[];
  constructor(id='spatial-virtual-32'){this.id=id;}
  async probe():Promise<SpatialOutputCapabilities[]>{
    // 32 Satelliten + 2 Subs, wie `virtualSpatialOutputLayout`.
    return [{id:this.id,label:'spatialMONK Virtual 32+2',transport:'virtual',
      maxDiscreteChannels:34,supportedSampleRates:[44100,48000,96000],
      sampleFormats:['f32'],supportsExclusive:false,clockDomain:'virtual',
      online:true}];
  }
  async open(config:SpatialOutputConfig):Promise<void>{
    if(this.active)throw new Error('Output already open');
    const [cap]=await this.probe();
    validateSpatialOutput(config,cap);
    this.active={...config,channelMap:[...config.channelMap]};
    this.sequence=0;this.peaks=[];this.lastBlock=[];
  }
  async write(block:readonly Float32Array[]):Promise<void>{
    if(!this.active)throw new Error('Output not open');
    this.peaks=checkSpatialBlock(block,this.active);
    // Copy: a reused ring buffer must not mutate the observed frame.
    this.lastBlock=block.map(ch=>ch.slice());
    this.sequence++;
  }
  snapshot():{sequence:number;channels:readonly Float32Array[]}{
    return {sequence:this.sequence,channels:this.lastBlock};
  }
  stats():SpatialOutputStats{
    return {blocks:this.sequence,underruns:0,latencyMs:null,peaks:[...this.peaks]};
  }
  async close():Promise<void>{this.active=null;this.lastBlock=[];this.peaks=[];}
}
/**
 * The bridge owns the active device. Switching devices must be explicit,
 * stop/close the previous adapter, validate new capabilities and channel
 * mapping, then open the next. No automatic fallback to DJ stereo.
 */
export class SpatialOutputRouter {
  private adapter:SpatialOutputAdapter|null=null;
  async activate(adapter:SpatialOutputAdapter,config:SpatialOutputConfig):Promise<void>{
    const capabilities=await adapter.probe();
    const cap=capabilities.find(x=>x.id===config.deviceId);
    if(!cap)throw new Error('Selected device not found');
    validateSpatialOutput(config,cap);
    if(this.adapter){await this.adapter.close();this.adapter=null;}
    await adapter.open(config);
    this.adapter=adapter;
  }
  async send(block:readonly Float32Array[]):Promise<void>{
    if(!this.adapter)throw new Error('No active spatial output');
    try{await this.adapter.write(block);}
    // Gerät weg oder Block ungültig: Ausgang freigeben, nie auf ein anderes Gerät ausweichen.
    catch(error){await this.stop();throw error;}
  }
  stats():SpatialOutputStats|null{return this.adapter?.stats()??null;}
  async stop():Promise<void>{
    const old=this.adapter;
    this.adapter=null;
    if(old)await old.close();
  }
}

/**
 * `deviceMap` des Session-Raums → Ausgangszuordnung des (virtuellen) Routers.
 * Ohne jede Zuordnung gilt die Identität (virtueller Standard, nichts markiert).
 * Sobald etwas zugeordnet ist, gilt nur die Zuordnung: nicht zugeordnete
 * Satelliten werden NICHT ausgegeben und in `unassigned` gemeldet; Konflikte
 * und Kanäle außerhalb des Geräts landen in `invalid`. Nie aus Position abgeleitet.
 */
export interface RoomOutputRouting {
  mode:'identity'|'device-map';
  /** Gerätekanal je logischem Busskanal (`null` = nicht ausgegeben). */
  channelMap:(number|null)[];
  unassigned:string[];
  invalid:string[];
}
export function resolveRoomOutputRouting(room:{speakerIds:readonly string[];deviceChannels:readonly (number|null)[]},
  maxDiscreteChannels:number):RoomOutputRouting{
  const n=room.speakerIds.length;
  if(room.deviceChannels.every(c=>c===null)){
    return {mode:'identity',channelMap:Array.from({length:n},(_,i)=>i<maxDiscreteChannels?i:null),
      unassigned:[],invalid:room.speakerIds.filter((_,i)=>i>=maxDiscreteChannels)};
  }
  const seen=new Map<number,number>();
  const channelMap:(number|null)[]=[];const unassigned:string[]=[];const invalid=new Set<string>();
  room.deviceChannels.forEach((ch,i)=>{
    const id=room.speakerIds[i];
    if(ch===null){unassigned.push(id);channelMap.push(null);return;}
    if(!Number.isSafeInteger(ch)||ch<0||ch>=maxDiscreteChannels){invalid.add(id);channelMap.push(null);return;}
    const prev=seen.get(ch);
    if(prev!==undefined){invalid.add(id);invalid.add(room.speakerIds[prev]);channelMap[prev]=null;channelMap.push(null);return;}
    seen.set(ch,i);channelMap.push(ch);
  });
  return {mode:'device-map',channelMap,unassigned,invalid:[...invalid]};
}

/** Logischen Block auf Gerätekanäle legen (Haupt-Thread/Prototyp; nicht im Render). */
export function routeBlockToDevice(block:readonly Float32Array[],routing:RoomOutputRouting,
  deviceChannels:number):Float32Array[]{
  const len=block[0]?.length??0;
  const out=Array.from({length:deviceChannels},()=>new Float32Array(len));
  routing.channelMap.forEach((dev,i)=>{if(dev!==null&&dev<deviceChannels&&block[i])out[dev].set(block[i]);});
  return out;
}
