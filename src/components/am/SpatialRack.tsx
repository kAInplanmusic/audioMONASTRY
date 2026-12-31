/**
 * spatialMONK · Objekte im Raum platzieren und bewegen
 * =====================================================
 * Vorlage: docs/design/audioMONASTRY-design.html + V2_UI_VERKABELUNG.md
 *
 * VERKABELUNG (korrigiert 2026-10-26): Diese Komponente ruft ausschließlich
 * Engine-Methoden auf, die es wirklich gibt —
 *   audioEngine.setSpatialPosition(track, x, y)   HRTF-Pan + N-Kanal-Gewichte
 *   audioEngine.setSpatialSetup(setupId)          Mehrkanal-Konfiguration
 *   audioEngine.setSpatialMode('ON_TOP'|'SEPARATION')
 * Vorher standen hier `setSpatialWidth` / `setSpatialObject`, die es NIE gab:
 * die Regler liefen per Optional-Chaining-Cast ins Leere (kein Klang).
 *
 * `sp.w` (Stereo-Breite) und `sp.K.z` (Distanz) haben im V2-Pfad keine
 * Entsprechung und sind deshalb entfernt statt als Attrappe stehen gelassen.
 * Der Pfad (`sp.spd`) ist echt: er bewegt die Quelle über setSpatialPosition.
 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DISPLAY_STEP_MS } from '../../core/audio/mainLevel';
import { audioEngine } from '../../utils/audioEngine';
import { readPluginSettings, writePluginSettings, isPluginSettingsHolder, subscribeSpatialSettings } from '../../utils/pluginSettings';
import { subscribePluginSettings } from '../../utils/pluginSettingsEvents';
import { AmCard, AmToggle, AmLed, AmXyPad, AmSeg, AmTabs, AmKnob, AM_MODULE } from './amUi';
import { DESK_TRACKS, type TrackType } from '../../types';
import { SpatialBigRoom, SpatialBigView } from '../SpatialBigView';
import { useBigView } from '../../hooks/useBigView';
import { LegacyRoomNotice, SpatialRoomEditor, ROOM_SECTION, loadSpatialRoom, pendingRoomConversion, saveSpatialRoom } from '../spatial/SpatialRoomEditor';
import { normalizeMotionPath, type MotionPath, type MotionPoint } from '../../core/spatial/v2/motionPath';
import {
  migrateRackObjects, planRoomLayout, setSourceFromNormalized, sourceNormalized, withRoomRevision, type SpatialRoomSetup,
} from '../../core/spatial/v2/roomSetup';
import {
  DEMO_MOTION_OPTIONS, DEMO_SECTION, DEMO_MAX_PERIOD_S, DEMO_MIN_PERIOD_S, demoPositionAt, isMovingDemo,
  normalizeDemoMotion, startDemo, type DemoMotionKind, type DemoMotionState, withRecordedPath,
} from '../../core/spatial/v2/demoMotion';
import { motionCommandFromText, motionCommandPath, type MotionCommand } from '../../core/spatial/v2/motionCommand';
import { effectSlotActive, normalizeEffectSlots } from '../../core/spatial/v2/effectSlots';
import { localToServerMs } from '../../core/audio/live/sharedTransportClock';
import { masterClock } from '../../core/clock/MonastryMasterClock';
import type { SpatialVec2 } from '../../core/spatial/v2/model';

/** Kanäle in Mixer-Reihenfolge 1–8 (Quellen, die über die Kanalzüge Ton senden). */
const CHANNELS: { id: TrackType; name: string }[] = [
  { id: 'channel1', name: 'Drops' },
  { id: 'channel2', name: 'Song' },
  { id: 'channel3', name: 'Drums' },
  { id: 'channel4', name: 'Synth' },
  { id: 'channel5', name: 'Instru' },
  { id: 'channel6', name: 'Vox' },
  { id: 'channel7', name: 'Sound' },
  { id: 'channel8', name: 'Stems' },
  // Titel auf den Pultkanälen
  ...DESK_TRACKS.map((id, i) => ({ id, name: `Kanal ${i + 1}` })),
];

/**
 * Rack-Stand. Quellpositionen gibt es hier NICHT: einzige Quelle ist
 * `room.sources` (Meter, Session-Abschnitt `room`); die normierte XY-Sicht
 * wird daraus abgeleitet. Demo-Bewegung lebt im Abschnitt `demo`.
 */
interface SpatialState {
  setup: string;
  mode: 'ON_TOP' | 'SEPARATION';
  enabled: Record<string, boolean>;
  recordedPaths?: Record<string, MotionPath>;
  /** Texte der vier Effekt-Tasten. */
  effectSlots: string[];
}

/** Bahn-Anzeige: 30 Bilder je Sekunde; bei „Reduzierte Bewegung“ im Betriebssystem zwei (Ton unverändert). */
const displayStepMs = () => (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 500 : DISPLAY_STEP_MS);

const nowMs = () => performance.now();
const serverNowMs = () => localToServerMs(performance.now(), masterClock.getServerOffsetMs());

function parseState(raw: Record<string, unknown> | null, room: SpatialRoomSetup): { state: SpatialState; room: SpatialRoomSetup; migrated: boolean } {
  const m = migrateRackObjects(room, raw?.objects);
  const enabled: Record<string, boolean> = {};
  const savedEnabled = (raw?.enabled && typeof raw.enabled === 'object' ? raw.enabled : {}) as Record<string, unknown>;
  for (const c of CHANNELS) enabled[c.id] = typeof savedEnabled[c.id] === 'boolean' ? savedEnabled[c.id] as boolean : m.enabled[c.id] === true;
  const recordedPaths: Record<string, MotionPath> = {};
  const rp = (raw?.recordedPaths ?? {}) as Record<string, unknown>;
  for (const c of CHANNELS) { const p = normalizeMotionPath(rp[c.id]); if (p) recordedPaths[c.id] = p; }
  return {
    room: m.room, migrated: m.migrated.length > 0 || raw?.objects !== undefined,
    state: {
      setup: typeof raw?.setup === 'string' ? raw.setup : '2.0',
      mode: raw?.mode === 'SEPARATION' ? 'SEPARATION' : 'ON_TOP',
      enabled, recordedPaths, effectSlots: normalizeEffectSlots(raw?.effectSlots),
    },
  };
}

function restore() {
  return parseState(readPluginSettings<Record<string, unknown>>('spatial'), loadSpatialRoom());
}

/** Position (Meter) → Engine. Normierte Legacy-Pan-Sicht wird aus dem Raum abgeleitet. */
function applyToEngine(ch: TrackType, room: SpatialRoomSetup, positionM: SpatialVec2 | null) {
  try {
    const p = positionM ?? { x: 0, y: 0 };
    const hw = room.widthM / 2, hd = room.depthM / 2;
    audioEngine.setSpatialPosition(ch, Math.max(-1, Math.min(1, p.x / hw)), Math.max(-1, Math.min(1, p.y / hd)));
    audioEngine.v2LiveSink.setSpatialTrackPosition(ch, { x: p.x, y: p.y });
  } catch { /* Engine noch nicht bereit */ }
}

/** Anzeige-Positionen der laufenden Bahn. Sie ändern sich je Bild; nur wer sie zeigt, zeichnet neu. */
type Positions = Record<string, SpatialVec2>;
interface LivePositions { get(): Positions; set(next: Positions): void; subscribe(listener: () => void): () => void }
function createLivePositions(): LivePositions {
  let value: Positions = {};
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => { value = next; listeners.forEach((l) => l()); },
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
  };
}
const usePositions = (live: LivePositions) => useSyncExternalStore(live.subscribe, live.get, live.get);

function LiveRoomEditor({ live, ...props }: Omit<React.ComponentProps<typeof SpatialRoomEditor>, 'livePositions'> & { live: LivePositions }) {
  return <SpatialRoomEditor {...props} livePositions={usePositions(live)} />;
}

function RoomMiniView({ room, enabled, live, preview, color }: {
  room: SpatialRoomSetup; enabled: Record<string, boolean>; live: LivePositions; preview: MotionCommand | null; color: string;
}) {
  const positions = usePositions(live);
  return (
    <div style={{ position: 'relative', width: 140, height: 140 * Math.min(3, Math.max(1 / 3, room.depthM / room.widthM)), maxHeight: 280, background: 'var(--pn2)', border: '1px solid var(--ln2)', borderRadius: 'var(--r)' }}>
      {preview?.ok && (
        <svg viewBox="-1 -1 2 2" preserveAspectRatio="none" aria-hidden="true" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}>
          <polyline fill="none" stroke={color} strokeWidth={1.5} strokeDasharray="4 3" vectorEffect="non-scaling-stroke"
            points={motionCommandPath(preview, room).map((p) => `${(p.x / (room.widthM / 2)).toFixed(3)},${(-p.y / (room.depthM / 2)).toFixed(3)}`).join(' ')} />
        </svg>
      )}
      {CHANNELS.map((c) => {
        if (!enabled[c.id]) return null;
        const at = positions[c.id];
        const n = at ? { x: at.x / (room.widthM / 2), y: at.y / (room.depthM / 2) } : sourceNormalized(room, c.id);
        return (
          <div
            key={c.id}
            style={{
              position: 'absolute',
              left: `${((n.x + 1) / 2) * 100}%`,
              top: `${(1 - (n.y + 1) / 2) * 100}%`,
              width: 10,
              height: 10,
              borderRadius: '50%',
              background: color,
              transform: 'translate(-50%,-50%)',
              boxShadow: `0 0 6px ${color}`,
            }}
            title={`${c.name} · X ${(n.x * room.widthM / 2).toFixed(2)} m · Y ${(n.y * room.depthM / 2).toFixed(2)} m`}
          />
        );
      })}
    </div>
  );
}

/** Raum der Großansicht: laufende Bahnen bewegen die Punkte mit. */
function LiveBigRoom({ room, enabled, live, ...props }: Omit<React.ComponentProps<typeof SpatialBigRoom>, 'sources'> & { room: SpatialRoomSetup; enabled: Record<string, boolean>; live: LivePositions }) {
  const positions = usePositions(live);
  const sources = CHANNELS.filter((c) => enabled[c.id]).map((c) => {
    const at = positions[c.id];
    return { ...c, ...(at ? { x: at.x / (room.widthM / 2), y: at.y / (room.depthM / 2) } : sourceNormalized(room, c.id)) };
  });
  return <SpatialBigRoom {...props} sources={sources} />;
}

export const SpatialRack = React.memo(function SpatialRack() {
  const [initial] = useState(restore);
  const [state, setState] = useState<SpatialState>(initial.state);
  const [room, setRoom] = useState<SpatialRoomSetup>(initial.room);
  const [demo, setDemo] = useState<DemoMotionState>(() => normalizeDemoMotion(readPluginSettings('spatial', { section: DEMO_SECTION })));
  const [activeChannel, setActiveChannel] = useState<TrackType>('channel1');
  const [activeTab, setActiveTab] = useState<'objects' | 'layout' | 'paths' | 'demo'>('objects');
  const recordingRef = useRef<{channel:TrackType;started:number;points:MotionPoint[]}|null>(null);
  const [recording,setRecording] = useState(false);
  const [loopRecorded,setLoopRecorded] = useState(true);
  const [holder,setHolder] = useState(()=>isPluginSettingsHolder('spatial'));
  const [live] = useState(createLivePositions);
  const [soloSpeaker, setSoloSpeaker] = useState('');
  const [demoPeriod, setDemoPeriod] = useState(8);
  const [motionText, setMotionText] = useState('');
  const [motionPreview, setMotionPreview] = useState<MotionCommand | null>(null);
  /** Stand vor dem letzten Textbefehl; null = nichts rückgängig zu machen. */
  const [motionUndo, setMotionUndo] = useState<DemoMotionState | null>(null);
  const setupRef = useRef(state.setup);
  const roomRef = useRef(room);
  const enabledRef = useRef(state.enabled);
  useLayoutEffect(() => { setupRef.current = state.setup; roomRef.current = room; enabledRef.current = state.enabled; });
  const color = AM_MODULE['spatial']?.color ?? '#4cc9f0';
  const layout = useMemo(() => planRoomLayout(room), [room]);
  const satellites = useMemo(() => layout.speakers.filter((s) => s.role === 'satellite'), [layout]);

  const [setups] = useState(() => {
    try {
      return audioEngine.getSpatialSetups().map((s) => ({ id: s.id, label: s.label }));
    } catch {
      return [{ id: '2.0', label: '2.0 (Stereo)' }];
    }
  });

  /** Nur Halter/Delegation schreibt den Raum (Store prüft zusätzlich). */
  const commitRoom = (next: SpatialRoomSetup) => {
    if (!isPluginSettingsHolder('spatial')) return;
    const value = withRoomRevision(roomRef.current, next);
    saveSpatialRoom(value);
    setRoom(value);
  };
  const commitDemo = (next: DemoMotionState) => {
    if (!holder || !isPluginSettingsHolder('spatial')) return;
    writePluginSettings('spatial', next, { section: DEMO_SECTION });
    setDemo(next);
  };

  // Anfangsstand in die Engine schreiben; Migration alter `objects` nur durch den Halter.
  useEffect(() => {
    try {
      audioEngine.setSpatialSetup(state.setup);
      audioEngine.setSpatialMode(state.mode);
    } catch { /* Engine noch nicht bereit */ }
    CHANNELS.forEach((c) => applyToEngine(c.id, room, state.enabled[c.id] ? room.sources[c.id] ?? null : null));
    if (initial.migrated && isPluginSettingsHolder('spatial'))
      saveSpatialRoom(withRoomRevision(loadSpatialRoom(), initial.room));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nur beim Einhängen
  }, []);

  // Eigene Befehle (aiMONK, Stimme) setzen Raumformat und Modus im Session-Stand; das Fenster des Halters übernimmt sie.
  useEffect(() => subscribePluginSettings('spatial', (settings, meta) => {
    if (!settings || !meta?.local) return;
    const { setup, mode } = parseState(settings, roomRef.current).state;
    setState((p) => (p.setup === setup && p.mode === mode ? p : { ...p, setup, mode }));
  }), []);

  useEffect(()=>{
    const unsubscribe=subscribeSpatialSettings(settings=>{
      if(isPluginSettingsHolder('spatial'))return;
      recordingRef.current=null;
      setRecording(false);
      const parsed=parseState((settings ?? null) as Record<string, unknown> | null, loadSpatialRoom());
      setRoom(parsed.room);
      // Ganzer Stand inkl. Raumformat und Modus: sonst schriebe der nächste Halter seine alten Werte zurück.
      setState(parsed.state);
      try {
        // Nur bei echtem Wechsel: das Raumformat baut den Spatial-Bus neu auf (kurze Ausblendung).
        if (parsed.state.setup !== setupRef.current) audioEngine.setSpatialSetup(parsed.state.setup);
        audioEngine.setSpatialMode(parsed.state.mode);
      } catch { /* Engine noch nicht bereit */ }
      CHANNELS.forEach((c) => applyToEngine(c.id, parsed.room, parsed.state.enabled[c.id] ? parsed.room.sources[c.id] ?? null : null));
      setDemo(normalizeDemoMotion(readPluginSettings('spatial', { section: DEMO_SECTION })));
    });
    const timer=window.setInterval(()=>{
      const owns=isPluginSettingsHolder('spatial');
      setHolder(owns);
      if(!owns&&recordingRef.current){recordingRef.current=null;setRecording(false);}
    },250);
    return ()=>{unsubscribe();window.clearInterval(timer);};
  },[]);

  // Persistieren (Session-Stand, nur der Halter schreibt). Abschnitte room/demo bleiben erhalten.
  useEffect(() => {
    if (!isPluginSettingsHolder('spatial')) return;
    const roomPart = readPluginSettings('spatial', { section: ROOM_SECTION });
    const demoPart = readPluginSettings('spatial', { section: DEMO_SECTION });
    // Alte `objects` erst fallen lassen, wenn der neue Raum gespeichert ist.
    const objects = pendingRoomConversion() ? readPluginSettings<Record<string, unknown>>('spatial')?.objects : undefined;
    writePluginSettings('spatial', {
      ...state,
      ...(objects ? { objects } : {}),
      ...(roomPart ? { [ROOM_SECTION]: roomPart } : {}),
      ...(demoPart ? { [DEMO_SECTION]: demoPart } : {}),
    });
  }, [state]);

  // Eine aufgezeichnete Bahn läuft wie jede Demo über den Session-Stand: alle hören und sehen dieselbe.
  const motion = useMemo(() => withRecordedPath(demo, state.recordedPaths), [demo, state.recordedPaths]);
  const playRecorded = demo.kind === 'path' && demo.sourceId === activeChannel;

  // Demo-Bewegung: Position = f(Session-Demo, Raum, Serverzeit) – alle Nutzer sehen dieselbe Bahn,
  // nur der Halter schreibt in die Engine. Kein Sprung am Schleifenende (periodische Bahn).
  useEffect(() => {
    if (motion.kind === 'off' || !motion.sourceId) { live.set({}); return; }
    const id = motion.sourceId as TrackType;
    let frame: number | null = null;
    // Der hörbare Weg läuft sample-genau im 3D-Monitor jedes Nutzers (`SpatialDemoFollower`); hier nur Anzeige/Legacy.
    const every = displayStepMs();
    let shown = -Infinity;
    const step = () => {
      const r = roomRef.current;
      const seconds = (serverNowMs() - motion.startedAtMs) / 1000;
      const p = demoPositionAt(motion, r, seconds,
        motion.kind === 'solo' ? planRoomLayout(r).speakers : []);
      if (p) {
        if (isPluginSettingsHolder('spatial')) applyToEngine(id, r, p);
        const now = nowMs();
        if (now - shown >= every) { shown = now; live.set({ [id]: p }); }
      }
      // Einmaliges Abspielen einer Aufnahme: am Ende geht die Quelle zurück an ihren Platz.
      if (motion.path && motion.endPhase && seconds >= motion.path.duration && isPluginSettingsHolder('spatial')) {
        const off = normalizeDemoMotion(null);
        writePluginSettings('spatial', off, { section: DEMO_SECTION });
        setDemo(off);
        return;
      }
      if (p && isMovingDemo(motion.kind)) frame = requestAnimationFrame(step);
    };
    step();
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      live.set({});
      const r = roomRef.current;
      if (isPluginSettingsHolder('spatial'))
        applyToEngine(id, r, enabledRef.current[id] ? r.sources[id] ?? null : null);
    };
  }, [motion, live]);

  const moveSource = (ch: TrackType, nx: number, ny: number) => {
    if(!holder)return;
    const rec = recordingRef.current;
    if(rec?.channel===ch){
      const time=Math.max(0,(nowMs()-rec.started)/1000);
      const x=Math.max(-1,Math.min(1,nx)),y=Math.max(-1,Math.min(1,ny));
      if(time<=3600 && rec.points.length<36000 && time>(rec.points.at(-1)?.time??-1))rec.points.push({time,x,y});
    }
    const next = setSourceFromNormalized(room, ch, nx, ny);
    if (state.enabled[ch]) applyToEngine(ch, next, next.sources[ch] ?? null);
    commitRoom(next);
  };
  const setEnabled = (ch: TrackType, on: boolean) => {
    if(!holder)return;
    if (!on && demo.kind === 'path' && demo.sourceId === ch) runDemo('off');
    applyToEngine(ch, room, on ? room.sources[ch] ?? null : null);
    setState(prev => ({ ...prev, enabled: { ...prev.enabled, [ch]: on } }));
  };

  const runDemo = (kind: DemoMotionKind) => {
    if (!holder) return;
    setMotionUndo(null);
    if (kind === 'off') { commitDemo(normalizeDemoMotion(null)); return; }
    commitDemo(startDemo(kind, activeChannel, serverNowMs(), {
      periodSec: demoPeriod, soloSpeakerId: kind === 'solo' ? (soloSpeaker || satellites[0]?.id || null) : null,
    }));
  };

  const playPath = (on: boolean, loop: boolean) => {
    if (!on) { runDemo('off'); return; }
    setMotionUndo(null);
    commitDemo(startDemo('path', activeChannel, serverNowMs(), loop ? {} : { endPhase: 1 }));
  };

  /** Geprüften Textbefehl übernehmen; vorher bewegt sich nichts. */
  const applyMotionText = () => {
    if (!holder || !motionPreview?.ok) return;
    setMotionUndo(demo);
    commitDemo(startDemo(motionPreview.kind, activeChannel, serverNowMs(), motionPreview.options));
    setMotionPreview(null);
  };

  /** Effekt-Taste: startet den belegten Text auf der gewählten Quelle, nochmal drücken hält an. */
  const pressEffectSlot = (text: string) => {
    const command = motionCommandFromText(text);
    if (!holder || recording || !command.ok) return;
    if (effectSlotActive(text, demo, activeChannel)) { runDemo('off'); return; }
    setMotionUndo(null);
    commitDemo(startDemo(command.kind, activeChannel, serverNowMs(), command.options));
  };
  const assignEffectSlot = (index: number) => {
    if (!holder || !motionPreview?.ok) return;
    setState((p) => ({ ...p, effectSlots: normalizeEffectSlots(p.effectSlots.map((t, i) => (i === index ? motionText : t))) }));
  };

  const toggleRecording = () => {
    if(!holder)return;
    if(recordingRef.current){
      const rec=recordingRef.current;
      recordingRef.current=null;
      setRecording(false);
      if(!isPluginSettingsHolder('spatial'))return; // Lock seit der letzten Halterabfrage verloren: verwerfen
      const duration=Math.max(0,(nowMs()-rec.started)/1000);
      const path=normalizeMotionPath({version:1,duration:Math.min(duration,3600),points:rec.points});
      if(path)setState(prev=>({...prev,recordedPaths:{...prev.recordedPaths,[rec.channel]:path}}));
    }else{
      if(demo.kind==='path')runDemo('off');
      const o=sourceNormalized(room,activeChannel);
      recordingRef.current={channel:activeChannel,started:nowMs(),points:[{time:0,x:o.x,y:o.y}]};
      setRecording(true);
    }
  };

  useEffect(()=>()=>{recordingRef.current=null;},[]);

  const setSetup = (id: string) => {
    if(!holder)return;
    setState((p) => ({ ...p, setup: id }));
    try { audioEngine.setSpatialSetup(id); } catch { /* noop */ }
  };

  const setMode = (mode: 'ON_TOP' | 'SEPARATION') => {
    if(!holder)return;
    setState((p) => ({ ...p, mode }));
    try { audioEngine.setSpatialMode(mode); } catch { /* noop */ }
  };

  const chName = (id: string) => CHANNELS.find((c) => c.id === id)?.name ?? id;
  const obj = sourceNormalized(room, activeChannel);
  const objOn = state.enabled[activeChannel] === true;
  const busy = recording || demo.kind !== 'off';
  const canRecord = demo.kind === 'off' || playRecorded;
  const canPlay = objOn && !!state.recordedPaths?.[activeChannel] && !recording && canRecord;
  const toggleLoop = () => { setLoopRecorded(!loopRecorded); if (playRecorded) playPath(true, !loopRecorded); };
  const selectSource = (id: string) => { if (!busy) setActiveChannel(id as TrackType); };
  const bigOpen = useBigView().current === 'spatial';

  return (
    <div className="am-rackrow" data-testid="spatial-rack">
      {bigOpen && (
        <SpatialBigView channels={CHANNELS} active={activeChannel} onActive={selectSource} fixed={busy} disabled={!holder}
          status={recording ? 'Bahn wird aufgenommen' : demo.kind === 'off' ? '' : `${chName(demo.sourceId)} bewegt sich`} mode={state.mode} onMode={setMode}
          room={<LiveBigRoom room={room} enabled={state.enabled} live={live} active={activeChannel} fixed={busy} disabled={!holder} onActive={selectSource} onMove={(id, x, y) => moveSource(id as TrackType, x, y)} />}
          inRoom={objOn} onInRoom={() => setEnabled(activeChannel, !objOn)}
          effects={state.effectSlots.map((text) => ({ text, on: effectSlotActive(text, demo, activeChannel), press: () => pressEffectSlot(text) }))} effectsReady={!recording && objOn}
          recording={recording} canRecord={canRecord} onRecord={toggleRecording} playing={playRecorded} canPlay={canPlay} onPlay={() => playPath(!playRecorded, loopRecorded)} loop={loopRecorded} onLoop={toggleLoop} />
      )}
      <LegacyRoomNotice room={room} canConfirm={holder} onConfirm={() => {
        if (!isPluginSettingsHolder('spatial')) return;
        const value = withRoomRevision(loadSpatialRoom(), room);
        saveSpatialRoom(value, true);
        setRoom({ ...value });
      }} />
      <AmCard title="Raum" style={{ width: 220 }}>
        <span className="am-lbl">Mehrkanal</span>
        <select
          className="am-sel"
          aria-label="Raum-Konfiguration"
          value={state.setup}
          onChange={(e) => setSetup(e.target.value)}
          disabled={!holder}
          style={{ width: '100%' }}
        >
          {setups.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        <div style={{ marginTop: 10 }}>
          <span className="am-lbl">Ausgabe</span>
          <AmSeg
            label="Spatial-Modus"
            value={state.mode}
            options={[['ON_TOP', 'ON TOP'], ['SEPARATION', 'SEPARATION']] as const}
            onChange={setMode}
          />
        </div>
        <p className="am-hint" style={{ marginTop: 8 }}>
          ON TOP: Stereo bleibt hörbar, Spatial-Bus läuft zusätzlich. SEPARATION: nur der Mehrkanal-Bus ist hörbar.
        </p>
        <p className="am-hint">Raum {room.widthM} × {room.depthM} m · Demo: <b>{demo.kind === 'off' ? 'aus' : `${demo.kind} · ${chName(demo.sourceId)}`}</b></p>
      </AmCard>

      <AmCard title={`Objekt · ${chName(activeChannel)}`} style={{ flex: 1, minWidth: 420 }}>
        <AmTabs
          tabs={[
            { id: 'objects', label: 'Objekte' },
            { id: 'layout', label: 'Raum' },
            { id: 'paths', label: 'Pfade' },
            { id: 'demo', label: 'Demo' },
          ]}
          active={activeTab}
          onChange={(id: string) => setActiveTab(id as 'objects' | 'layout' | 'paths' | 'demo')}
        />
        <div id={`panel-${activeTab}`} role="tabpanel" aria-labelledby={`tab-${activeTab}`}>
          {activeTab === 'objects' && (
            <>
              <div className="am-row am-c" style={{ gap: 4, marginTop: 12, flexWrap: 'wrap' }}>
                {CHANNELS.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`am-tg ${activeChannel === c.id ? 'am-on' : ''}`}
                    onClick={() => selectSource(c.id)}
                    aria-pressed={activeChannel === c.id}
                    disabled={busy && activeChannel !== c.id}
                    aria-label={`Kanal ${c.name}`}
                  >
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {c.name}
                      <AmLed on={state.enabled[c.id]} color={state.enabled[c.id] ? 'ok' : 'lock'} size="xs" />
                    </span>
                  </button>
                ))}
              </div>

              <div className="am-row am-c" style={{ gap: 16, marginTop: 12 }}>
                <div style={{ flex: 1, maxWidth: 320 }}>
                  <AmXyPad
                    x={obj.x}
                    y={obj.y}
                    onChange={(x, y) => moveSource(activeChannel, x, y)}
                    label={`${chName(activeChannel)} Position`}
                    xLabel="Links/Rechts"
                    yLabel="Hinten/Vorne"
                    grid
                    quadrantLabels={{ tl: 'L·V', tr: 'R·V', bl: 'L·H', br: 'R·H' }}
                  />
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                  <AmToggle
                    on={objOn}
                    onClick={() => setEnabled(activeChannel, !objOn)}
                    kind="m"
                    ariaLabel={`${chName(activeChannel)} im Raum aktiv`}
                  >
                    {objOn ? 'ON' : 'OFF'}
                  </AmToggle>
                  <span className="am-hint" style={{ textAlign: 'center', maxWidth: 90 }}>
                    X {(room.sources[activeChannel]?.x ?? 0).toFixed(2)} m<br />Y {(room.sources[activeChannel]?.y ?? 0).toFixed(2)} m
                  </span>
                </div>
              </div>
            </>
          )}
          {activeTab === 'layout' && (
            <div style={{ marginTop: 12 }}>
              <p className="am-hint">
                Konfiguration: <b>{state.setup}</b> · Ausgabe: <b>{state.mode === 'ON_TOP' ? 'ON TOP' : 'SEPARATION'}</b>.
              </p>
              <LiveRoomEditor disabled={!holder} room={room} onRoomChange={(next) => {
                  setRoom(next);
                  CHANNELS.forEach((c) => { if (state.enabled[c.id] && !live.get()[c.id]) applyToEngine(c.id, next, next.sources[c.id] ?? null); });
                }}
                live={live} demo={motion}
                sources={CHANNELS.map((c) => ({ id: c.id, name: c.name }))} />
            </div>
          )}
          {activeTab === 'paths' && (
            <div style={{ marginTop: 12 }}>
              <div className="am-row am-c" style={{gap:8,flexWrap:'wrap'}}>
                <button type="button" className="am-tg" aria-pressed={recording} onClick={toggleRecording} disabled={!holder||!canRecord}>{recording?'STOP REC':'REC'}</button>
                <button type="button" className="am-tg" aria-pressed={playRecorded} disabled={!holder||!canPlay} onClick={()=>playPath(!playRecorded,loopRecorded)}>{playRecorded?'STOP':'PLAY'}</button>
                <button type="button" className="am-tg" aria-pressed={loopRecorded} onClick={toggleLoop} disabled={!holder}>LOOP {loopRecorded?'ON':'OFF'}</button>
              </div>
              <p className="am-hint">Aufnahme: XY-Punkte des gewählten Kanals (normiert, beim Abspielen auf den aktuellen Raum skaliert). Der Pfad wird mit den Plugin-Einstellungen gespeichert, beim Abspielen hören und sehen alle dieselbe Bahn.</p>
            </div>
          )}
          {activeTab === 'demo' && (
            <div style={{ marginTop: 12 }} data-testid="spatial-demo">
              <p className="am-hint">Bewegt <b>{chName(activeChannel)}</b> · Stand liegt in der Session (alle sehen dieselbe Bahn) · nur der Halter steuert.</p>
              <div role="group" aria-label="Effekt-Tasten" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: 6, marginBottom: 10 }}>
                {state.effectSlots.map((text, i) => {
                  const on = effectSlotActive(text, demo, activeChannel);
                  return (
                    <button key={i} type="button" className={`am-tg ${on ? 'am-on' : ''}`} aria-pressed={on} title={text}
                      aria-label={`Effekt ${i + 1}: ${text}`} disabled={!holder || recording || !objOn} onClick={() => pressEffectSlot(text)}
                      style={{ minHeight: 40, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{i + 1} · {text}</button>
                  );
                })}
              </div>
              <div className="am-row am-c" style={{ gap: 6, flexWrap: 'wrap' }}>
                {DEMO_MOTION_OPTIONS.map((o) => (
                  <button key={o.kind} type="button" className={`am-tg ${demo.kind === o.kind ? 'am-on' : ''}`}
                    aria-pressed={demo.kind === o.kind} disabled={!holder || recording || (o.kind !== 'off' && !objOn)}
                    onClick={() => runDemo(o.kind)}>{o.label}</button>
                ))}
              </div>
              <div className="am-row am-c" style={{ gap: 12, marginTop: 10, flexWrap: 'wrap' }}>
                <label className="am-lbl">Solo-Kanal
                  <select className="am-sel" aria-label="Solo-Lautsprecher" value={soloSpeaker} disabled={!holder}
                    onChange={(e) => setSoloSpeaker(e.target.value)} style={{ display: 'block' }}>
                    <option value="">{satellites[0]?.id ?? '–'}</option>
                    {satellites.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
                  </select>
                </label>
                <AmKnob size="s" value={demoPeriod} min={DEMO_MIN_PERIOD_S} max={DEMO_MAX_PERIOD_S} def={8}
                  label="Periode" title="Sekunden je Umlauf" disabled={!holder}
                  onChange={(v) => setDemoPeriod(Math.round(v))} />
              </div>
              <form className="am-row am-c" style={{ gap: 6, marginTop: 10, flexWrap: 'wrap' }}
                onSubmit={(e) => { e.preventDefault(); setMotionPreview(motionCommandFromText(motionText)); }}>
                <input className="am-sel" type="text" maxLength={500} aria-label="Bewegung beschreiben" value={motionText}
                  placeholder="z. B. Kreis linksherum 6 Sekunden endlos" disabled={!holder} style={{ flex: 1, minWidth: 220 }}
                  onChange={(e) => { setMotionText(e.target.value); setMotionPreview(null); }} />
                <button type="submit" className="am-tg" disabled={!holder || !motionText.trim()}>VORSCHAU</button>
                <button type="button" className="am-tg" disabled={!holder || recording || !objOn || !motionPreview?.ok}
                  onClick={applyMotionText}>ÜBERNEHMEN</button>
                <button type="button" className="am-tg" disabled={!holder || recording || !motionUndo}
                  onClick={() => { if (motionUndo) commitDemo(motionUndo); setMotionUndo(null); }}>RÜCKGÄNGIG</button>
              </form>
              {motionPreview?.ok && (
                <div className="am-row am-c" role="group" aria-label="Vorschau auf Effekt-Taste legen" style={{ gap: 6, marginTop: 6 }}>
                  <span className="am-lbl">Auf Taste legen</span>
                  {state.effectSlots.map((_, i) => (
                    <button key={i} type="button" className="am-tg" aria-label={`Auf Effekt-Taste ${i + 1} legen`} disabled={!holder}
                      onClick={() => assignEffectSlot(i)}>{i + 1}</button>
                  ))}
                </div>
              )}
              {motionPreview && <p role="status" className="am-hint" data-testid="motion-preview">
                {motionPreview.ok ? `Vorschau: ${motionPreview.summary}` : motionPreview.reason}
              </p>}
              <p className="am-hint">Solo: Quelle exakt auf dem gewählten Satelliten (nur Satelliten im Raum, keine Subs). Bewegungen sind periodisch ohne Sprung am Schleifenende; Bahn bleibt innerhalb des Raums.</p>
            </div>
          )}
        </div>
      </AmCard>

      <AmCard title="Ansicht" style={{ width: 160 }}>
        <RoomMiniView room={room} enabled={state.enabled} live={live} preview={motionPreview} color={color} />
        <span className="am-hint" style={{ marginTop: 6, display: 'block', textAlign: 'center' }}>
          {CHANNELS.filter((c) => state.enabled[c.id]).length} Objekte im Raum
        </span>
      </AmCard>
    </div>
  );
});
