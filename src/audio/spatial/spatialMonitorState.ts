import {readPluginSettings,subscribeSpatialSettings} from '../../utils/pluginSettings';
import {isBusTrack} from '../../types';
import {normalizeRoomSetup,sourceNormalized,type SpatialRoomSetup} from '../../core/spatial/v2/roomSetup';

export type SpatialMonitorObject={x:number;y:number;on:boolean};
type Snapshot=Readonly<Record<string,SpatialMonitorObject>>;
const EMPTY:Snapshot=Object.freeze({});
let current:Snapshot=EMPTY;
const listeners=new Set<()=>void>();
let initialized=false;

/** Accept only valid source IDs and finite coordinates from replicated session state. */
function validatedObjects(settings:unknown):Snapshot{
  if(!settings||typeof settings!=='object')return EMPTY;
  let objects=(settings as {objects?:unknown}).objects;
  // Seit 2026-12-15 leben Quellpositionen in `room.sources` (Meter) und `enabled`.
  const room=(settings as {room?:unknown}).room;
  const enabled=(settings as {enabled?:unknown}).enabled;
  // Ohne gespeicherten Raum gilt der Standardraum: eine aktivierte Quelle zählt trotzdem.
  if((!objects||typeof objects!=='object')&&enabled&&typeof enabled==='object'){
    const r=normalizeRoomSetup(room);
    const derived:Record<string,SpatialMonitorObject>={};
    for(const [id,on] of Object.entries(enabled as Record<string,unknown>)){
      if(typeof on!=='boolean')continue;
      const n=sourceNormalized(r,id);
      derived[id]={x:n.x,y:n.y,on};
    }
    objects=derived;
  }
  if(!objects||typeof objects!=='object'||Array.isArray(objects))return EMPTY;
  const validated:Record<string,SpatialMonitorObject>={};
  for(const [key,value] of Object.entries(objects)){
    if(!isBusTrack(key)||!value||typeof value!=='object'||Array.isArray(value))continue;
    const v=value as Partial<SpatialMonitorObject>;
    if(typeof v.x==='number'&&Number.isFinite(v.x)&&typeof v.y==='number'&&Number.isFinite(v.y)&&typeof v.on==='boolean')
      validated[key]={x:v.x,y:v.y,on:v.on};
  }
  return Object.keys(validated).length?validated:EMPTY;
}

function sameObjects(a:Snapshot,b:Snapshot):boolean{
  const aKeys=Object.keys(a),bKeys=Object.keys(b);
  return aKeys.length===bKeys.length&&aKeys.every(key=>{
    const x=a[key],y=b[key];
    return !!y&&x.x===y.x&&x.y===y.y&&x.on===y.on;
  });
}

export function getSpatialMonitorSnapshot():Snapshot{
  if(!initialized){
    initialized=true;
    current=validatedObjects(readPluginSettings('spatial'));
  }
  return current;
}
export function subscribeSpatialMonitor(listener:()=>void):()=>void{
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}
export function publishSpatialMonitor(objects:Record<string,SpatialMonitorObject>):void{
  const next=validatedObjects({objects});
  if(initialized&&sameObjects(current,next))return;
  initialized=true;
  current=next;
  listeners.forEach(fn=>fn());
}

/** React subscription survives rack unmounts and session holder changes. */
subscribeSpatialSettings(settings=>{
  acceptRoom(settings);
  const next=validatedObjects(settings);
  if(initialized&&sameObjects(current,next))return;
  initialized=true;
  current=next;
  listeners.forEach(fn=>fn());
});

/** Session-Raum für Monitor/Bus/Meter (eine Quelle mit Editor und Visualisierung). */
let currentRoom:SpatialRoomSetup|null=null;
let roomKey='';
const roomListeners=new Set<()=>void>();
function readRoom(settings:unknown):SpatialRoomSetup{
  const raw=settings&&typeof settings==='object'?(settings as {room?:unknown}).room:undefined;
  return normalizeRoomSetup(raw);
}
export function getSpatialRoomSnapshot():SpatialRoomSetup{
  if(!currentRoom){currentRoom=readRoom(readPluginSettings('spatial'));roomKey=JSON.stringify(currentRoom);}
  return currentRoom;
}
export function subscribeSpatialRoom(listener:()=>void):()=>void{
  roomListeners.add(listener);
  return ()=>{roomListeners.delete(listener);};
}
function acceptRoom(settings:unknown):void{
  const next=readRoom(settings);
  const key=JSON.stringify(next);
  if(currentRoom&&key===roomKey)return;
  currentRoom=next;roomKey=key;
  roomListeners.forEach(fn=>fn());
}
