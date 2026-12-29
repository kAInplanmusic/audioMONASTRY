import React, { useEffect, useMemo, useRef, useState } from 'react';
import { spatialMeterBridge } from '../../core/spatial/v2/meterBridge';
import type { VirtualFrame } from '../../core/spatial/v2/virtualInterface';
import type { SpatialVec2 } from '../../core/spatial/v2/model';
import { SPATIAL_CLUB_COUNTS, createChannelProbeSchedule, type SpatialClubCount } from '../../core/spatial/v2/clubPlanner';
import {
  editSpeaker, legacyRoomConversion, migrateRoomSetup, planRoomLayout, recomputeRoom, resetRoom, setSpeakerLocked, setSpeakerMuted, setSpeakerSolo, setRoomPanLaw,
  ROOM_MAX_M, ROOM_MIN_M, withRoomRevision, type SpatialRoomSetup,
} from '../../core/spatial/v2/roomSetup';
import {
  importSpatialRoomPresetText, serializeSpatialRoomPreset, spatialRoomPresetFileName,
} from '../../core/spatial/v2/roomFormat';
import { PRESET_FILE_TYPE, pickUserTextFile, saveTextToUserFile } from '../../utils/userExport';
import { SPATIAL_PAN_LAWS, type SpatialPanLaw } from '../../core/spatial/v2/panLaw';
import {
  flushPluginSettings, isPluginSettingsHolder, readPluginSettings, subscribeSpatialSettings, writePluginSettings,
} from '../../utils/pluginSettings';
import { storageGetJson } from '../../utils/storage';
import { SpatialLiveVisualizer } from './SpatialLiveVisualizer';
import { SpatialExportPanel } from './SpatialExportPanel';
import type { DemoMotionState } from '../../core/spatial/v2/demoMotion';
import { SpatialDevicePanel } from './SpatialDevicePanel';
import { buildSpeakerReport, speakerReportFileName, speakerReportToCsv } from '../../core/spatial/v2/speakerReport';

const PAN_LAW_LABEL: Record<SpatialPanLaw, string> = {
  'equal-power': 'Equal-Power (Azimut)',
  vbap2d: '2D-VBAP (exakt)',
  dbap: 'DBAP (Fläche, nach Abstand)',
  hoa2d: 'Ambisonics 2D (breit, für Flächen)',
};

/** Abschnitt im Session-Stand des spatial-Plugins. */
export const ROOM_SECTION = 'room';
/** Alte Schlüssel der zusammengeführten Editoren – nur einmalige Migration. */
const LEGACY_CLUB_KEY = 'spatialmonk-club-setup-v3';
const LEGACY_XY_KEY = 'spatialmonk-v2-xy-room-ui';

const storedRoom = () => ({
  room: readPluginSettings('spatial', { section: ROOM_SECTION }),
  club: storageGetJson(LEGACY_CLUB_KEY),
  xy: storageGetJson(LEGACY_XY_KEY),
});

export function loadSpatialRoom(): SpatialRoomSetup {
  return migrateRoomSetup(storedRoom()).setup;
}

/** Offene Umstellung eines alten Setups; solange sie nicht bestätigt ist, wird der Raum nicht gespeichert. */
export const pendingRoomConversion = () => legacyRoomConversion(storedRoom());

/** Einziger Schreibweg des Raums; `confirmed` speichert ein altes Setup als neues Club-Setup. */
export function saveSpatialRoom(room: SpatialRoomSetup, confirmed = false): void {
  if (confirmed || !pendingRoomConversion()) writePluginSettings('spatial', room, { section: ROOM_SECTION });
}

/** Hinweis und Bestätigung für ein altes Setup (quadratisch oder 18 Kanäle). */
export function LegacyRoomNotice({ room, canConfirm, onConfirm }: { room: SpatialRoomSetup; canConfirm: boolean; onConfirm: () => void }) {
  const change = pendingRoomConversion();
  if (!change) return null;
  const layout = planRoomLayout(room);
  const mapped = layout.speakers.filter((s) => s.outputChannel !== null).length;
  return <div role="status" aria-label="Altes Raum-Setup" className="am-hint" style={{ flexBasis: '100%', display: 'grid', gap: 6, justifyItems: 'start' }}>
    <b>Altes Raum-Setup: {change.square ? 'quadratisch, ' : ''}{change.from} Kanäle</b>
    <span>Als Club-Setup: {room.satellites} Kanäle{room.subs ? ` + ${room.subs} Sub` : ''} auf {room.widthM} × {room.depthM} m.
      {' '}{mapped ? `${mapped} von ${layout.speakers.length} Ausgängen zugeordnet.` : 'Ausgänge danach neu zuordnen.'}
      {change.kept > 0 ? ` ${change.kept} alte Lautsprecher-Positionen bleiben aufbewahrt.` : ''}</span>
    <span>Lautsprecher: {layout.speakers.map((s) => s.id).join(', ')}</span>
    <span>Änderungen am Raum werden erst nach der Bestätigung gespeichert.</span>
    {canConfirm && <button type="button" className="am-tg" onClick={onConfirm}>ALS CLUB-SETUP SPEICHERN</button>}
  </div>;
}

export interface RoomEditorSource { id: string; name: string; color?: string }

/**
 * spatialMONK Raum-Editor: ein Zustand für Raum (X/Y getrennt), Satelliten,
 * Subs, L/R-Anker, Korrekturen, Quellpositionen und Gerätezuordnung.
 * Planung in `core/spatial/v2/roomSetup.ts`; keine Hardwareausgabe.
 */
export function SpatialRoomEditor({ disabled = false, sources = [], onSourcePosition, onLayoutChange,
  room: roomProp, onRoomChange, livePositions, demo }: {
  disabled?: boolean;
  sources?: readonly RoomEditorSource[];
  onSourcePosition?: (id: string, positionM: SpatialVec2) => void;
  onLayoutChange?: (layoutId: string) => void;
  /** Gesteuert: der Raumzustand gehört dem Aufrufer (SpatialRack), eine Quelle. */
  room?: SpatialRoomSetup;
  onRoomChange?: (room: SpatialRoomSetup) => void;
  /** Aktuelle (z. B. Demo-)Positionen der Quellen für die Visualisierung. */
  livePositions?: Readonly<Record<string, SpatialVec2>>;
  /** Laufende Demo-Bahn für die Testspur. */
  demo?: DemoMotionState;
}) {
  const [expanded, setExpanded] = useState(false);
  const [ownRoom, setOwnRoom] = useState<SpatialRoomSetup>(loadSpatialRoom);
  const room = roomProp ?? ownRoom;
  const controlled = roomProp !== undefined;
  const [editingId, setEditingId] = useState<string>('');
  const [showTable, setShowTable] = useState(false);
  const [visualizerOpen, setVisualizerOpen] = useState(false);
  const [meterFrame, setMeterFrame] = useState<VirtualFrame | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const dragRef = useRef<string | null>(null);
  const canWrite = !disabled;

  useEffect(() => subscribeSpatialSettings(() => {
    if (controlled || isPluginSettingsHolder('spatial')) return;
    setOwnRoom(loadSpatialRoom());
  }), [controlled]);
  useEffect(() => {
    spatialMeterBridge.configure(room.satellites);
    return spatialMeterBridge.subscribe(setMeterFrame);
  }, [room.satellites]);

  /** Nur Halter/Delegation schreiben; der Store verwirft alles andere zusätzlich. */
  const commit = (next: (old: SpatialRoomSetup) => SpatialRoomSetup) => {
    if (!canWrite || !isPluginSettingsHolder('spatial')) return;
    const value = withRoomRevision(room, next(room));
    saveSpatialRoom(value);
    if (onRoomChange) onRoomChange(value); else setOwnRoom(value);
  };

  /** Eigenes Raum-Preset als Datei (Nutzeraktion, AGENTS.md §2.2); Server bleibt Wahrheit. */
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  const exportPreset = async () => {
    const name = spatialRoomPresetFileName();
    try {
      const r = await saveTextToUserFile(serializeSpatialRoomPreset(room), name, PRESET_FILE_TYPE);
      setFileNotice(r === 'cancelled' ? 'Export abgebrochen.' : `Raum-Preset exportiert: ${name}`);
    } catch (e) { setFileNotice(`Export fehlgeschlagen: ${(e as Error).message}`); }
  };
  /** Lautsprecher-Bericht (gerechnet, nicht gemessen) als CSV – nur auf Nutzeraktion. */
  const exportReport = async () => {
    const name = speakerReportFileName();
    try {
      const r = await saveTextToUserFile(speakerReportToCsv(buildSpeakerReport(planRoomLayout(room), room.listenerM)),
        name, { description: 'CSV-Bericht', accept: { 'text/csv': ['.csv'] } });
      setFileNotice(r === 'cancelled' ? 'Export abgebrochen.' : `Lautsprecher-Bericht exportiert: ${name}`);
    } catch (e) { setFileNotice(`Export fehlgeschlagen: ${(e as Error).message}`); }
  };
  const importPreset = async () => {
    if (!canWrite || !isPluginSettingsHolder('spatial')) { setFileNotice('Import nur für den Halter des Plugins.'); return; }
    try {
      const picked = await pickUserTextFile(PRESET_FILE_TYPE);
      if (!picked) { setFileNotice('Import abgebrochen.'); return; }
      const r = importSpatialRoomPresetText(picked.text, {
        isHolder: () => canWrite && isPluginSettingsHolder('spatial'),
        current: () => room,
        write: (value) => writePluginSettings('spatial', value, { section: ROOM_SECTION }),
        flush: () => flushPluginSettings('spatial'),
        confirmConversion: (from, to) => window.confirm(`Die Datei hat ${from} Kanäle. Das Club-Setup kennt 12, 16, 24 oder 32. Mit ${to} Kanälen laden?`),
      });
      if (!r.ok) { setFileNotice(`Import abgelehnt: ${r.message}`); return; }
      if (onRoomChange) onRoomChange(r.room); else setOwnRoom(r.room);
      setFileNotice(`Raum-Preset geladen: ${picked.name}${r.ignored.length ? ` (ignoriert: ${r.ignored.join(', ')})` : ''}`);
    } catch (e) { setFileNotice(`Import fehlgeschlagen: ${(e as Error).message}`); }
  };

  const layout = useMemo(() => planRoomLayout(room), [room]);
  const report = useMemo(() => buildSpeakerReport(layout, room.listenerM), [layout, room.listenerM]);
  const editing = layout.speakers.find((s) => s.id === editingId) ?? layout.speakers[0];
  const warnIds = useMemo(() => new Set(layout.warnings.flatMap((w) => w.ids)), [layout.warnings]);

  const setDim = (key: 'widthM' | 'depthM', value: string) => {
    const n = Number(value);
    if (value.trim() === '' || !Number.isFinite(n) || n < ROOM_MIN_M || n > ROOM_MAX_M) return;
    commit((old) => ({ ...old, [key]: n }));
  };
  const setAnchor = (side: 'left' | 'right', axis: 'x' | 'y', value: string) => {
    const n = Number(value);
    if (value.trim() === '' || !Number.isFinite(n)) return;
    commit((old) => ({ ...old, anchors: { ...old.anchors, [side]: { ...old.anchors[side], [axis]: n } } }));
  };

  const scale = Math.min(340 / room.widthM, 340 / room.depthM);
  const toX = (x: number) => 200 + x * scale;
  const toY = (y: number) => 200 - y * scale;
  const fromPointer = (cx: number, cy: number): SpatialVec2 | null => {
    const m = svgRef.current?.getScreenCTM?.();
    if (!m) return null;
    const p = new DOMPoint(cx, cy).matrixTransform(m.inverse());
    const hw = room.widthM / 2, hd = room.depthM / 2;
    return { x: Math.max(-hw, Math.min(hw, (p.x - 200) / scale)), y: Math.max(-hd, Math.min(hd, (200 - p.y) / scale)) };
  };
  const moveSource = (id: string, positionM: SpatialVec2) => {
    commit((old) => ({ ...old, sources: { ...old.sources, [id]: positionM } }));
    onSourcePosition?.(id, positionM);
  };

  return <div style={{ display: 'grid', gap: 8 }}>
    <button type="button" className="am-tg" onClick={() => setExpanded((x) => !x)}
      aria-expanded={expanded}>RAUM & LS SETUP {expanded ? '▴' : '▾'}</button>
    {expanded && <>
      <div className="am-hint">Ein Raumzustand · X/Y getrennt · Ohrhöhe · Session-Stand · keine Hardwareausgabe · Rev. {room.revision}</div>
      <div role="group" aria-label="Raum-Preset-Datei" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" className="am-tg" onClick={() => { void exportPreset(); }}>RAUM EXPORT</button>
        <button type="button" className="am-tg" onClick={() => { void exportReport(); }}>BERICHT CSV</button>
        {canWrite && <button type="button" className="am-tg" onClick={() => { void importPreset(); }}>RAUM IMPORT</button>}
        {room.importedSpeakers.length > 0 && <span className="am-hint">{room.importedSpeakers.length} übernommene Alt-Lautsprecher aufbewahrt (nicht im Wandplan)</span>}
        {fileNotice && <span role="status" className="am-hint">{fileNotice}</span>}
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <label className="am-lbl">X · Breite (m)
          <input className="am-sel" type="number" min={ROOM_MIN_M} max={ROOM_MAX_M} step={0.1}
            value={room.widthM} disabled={disabled} onChange={(e) => setDim('widthM', e.target.value)}
            style={{ width: '100%', display: 'block' }}/>
        </label>
        <label className="am-lbl">Y · Tiefe (m)
          <input className="am-sel" type="number" min={ROOM_MIN_M} max={ROOM_MAX_M} step={0.1}
            value={room.depthM} disabled={disabled} onChange={(e) => setDim('depthM', e.target.value)}
            style={{ width: '100%', display: 'block' }}/>
        </label>
        <label className="am-lbl">Satelliten
          <select className="am-sel" value={room.satellites} disabled={disabled}
            onChange={(e) => commit((old) => ({ ...old, satellites: Number(e.target.value) as SpatialClubCount }))}
            style={{ width: '100%', display: 'block' }}>
            {SPATIAL_CLUB_COUNTS.map((n) => <option key={n} value={n}>{n} Kanäle</option>)}
          </select>
        </label>
        <label className="am-lbl">Separate Subwoofer
          <select className="am-sel" value={room.subs} disabled={disabled}
            onChange={(e) => commit((old) => ({ ...old, subs: Number(e.target.value) as 0 | 1 | 2 }))}
            style={{ width: '100%', display: 'block' }}>
            {[0, 1, 2].map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
        <label className="am-lbl">Panning
          <select className="am-sel" aria-label="Panning-Gesetz" value={room.panLaw} disabled={disabled}
            onChange={(e) => commit((old) => setRoomPanLaw(old, e.target.value as SpatialPanLaw))}
            style={{ width: '100%', display: 'block' }}>
            {SPATIAL_PAN_LAWS.map((law) => <option key={law} value={law}>{PAN_LAW_LABEL[law]}</option>)}
          </select>
        </label>
      </div>
      <label className="am-lbl">
        <input type="checkbox" checked={room.anchors.enabled} disabled={disabled}
          onChange={(e) => commit((old) => ({ ...old, anchors: { ...old.anchors, enabled: e.target.checked } }))}/>
        {' '}Vorhandene Stereo L/R als feste Anker (gemessen, verbrauchen zwei Plätze)
      </label>
      {room.anchors.enabled && <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
        {([['left', 'x', 'Links X'], ['left', 'y', 'Links Y'], ['right', 'x', 'Rechts X'], ['right', 'y', 'Rechts Y']] as const)
          .map(([side, axis, label]) => <label className="am-lbl" key={side + axis}>{label} (m)
            <input className="am-sel" type="number" step={0.05} value={room.anchors[side][axis]}
              style={{ display: 'block', width: '100%' }} disabled={disabled}
              onChange={(e) => setAnchor(side, axis, e.target.value)}/>
          </label>)}
      </div>}
      {layout.warnings.length > 0 && <ul role="alert" className="am-hint"
        style={{ color: 'var(--warn)', margin: 0, paddingLeft: 16 }}>
        {layout.warnings.map((w, i) => <li key={i}>{w.message}</li>)}
      </ul>}
      {layout.plan && <>
        <svg ref={svgRef} viewBox="0 0 400 400" width="100%" role="img"
          aria-label={`Rechteckiger Raum ${room.widthM} mal ${room.depthM} Meter, ${room.satellites} Satelliten`}
          style={{ background: '#111d2b', borderRadius: 7, maxHeight: 360, touchAction: 'none' }}
          onPointerMove={(e) => {
            if (!dragRef.current || disabled) return;
            const p = fromPointer(e.clientX, e.clientY);
            if (p) moveSource(dragRef.current, p);
          }}
          onPointerUp={() => { dragRef.current = null; }}
          onPointerCancel={() => { dragRef.current = null; }}>
          <rect x={200 - room.widthM * scale / 2} y={200 - room.depthM * scale / 2}
            width={room.widthM * scale} height={room.depthM * scale} stroke="#8ba2b8" strokeWidth="2" fill="none"/>
          {layout.speakers.map((s) => <g key={s.id}>
            <circle cx={toX(s.positionM.x)} cy={toY(s.positionM.y)}
              r={s.kind === 'anchor' ? 7 : s.role === 'subwoofer' ? 6.5 : 4.5}
              fill={s.kind === 'anchor' ? '#edaa56' : s.role === 'subwoofer' ? '#e879f9'
                : s.kind === 'locked' ? '#a3e635' : s.kind === 'edited' ? '#facc15' : '#5fc4f2'}
              stroke={warnIds.has(s.id) ? '#ef4444' : 'none'} strokeWidth={2}/>
            <title>{s.id} ({s.kind}) · X={s.positionM.x.toFixed(3)}m Y={s.positionM.y.toFixed(3)}m</title>
          </g>)}
          <circle cx="200" cy="200" r="5" fill="#43d6a4"/>
          {sources.map((src) => {
            const p = room.sources[src.id] ?? { x: 0, y: 0 };
            return <g key={src.id} style={{ cursor: disabled ? 'default' : 'grab' }}
              onPointerDown={(e) => {
                if (disabled) return;
                dragRef.current = src.id;
                svgRef.current?.setPointerCapture?.(e.pointerId);
              }}>
              <rect x={toX(p.x) - 5} y={toY(p.y) - 5} width={10} height={10} fill={src.color ?? '#fb923c'}/>
              <title>{src.name}: X {p.x.toFixed(2)} m / Y {p.y.toFixed(2)} m</title>
            </g>;
          })}
          <text x="200" y="18" fontSize="11" fill="#dce8f6" textAnchor="middle">FRONT</text>
          <text x="200" y="393" fontSize="11" fill="#dce8f6" textAnchor="middle">REAR</text>
        </svg>
        <div className="am-hint">
          {room.satellites} Satelliten · {layout.plan.totalRequiredOutputs} diskrete Ausgänge inkl. Subs ·
          größter Winkelabstand {layout.plan.maxAngularGapDeg.toFixed(2)}° (Auto-Plan).
          Geometrische Delays sind KEINE gemessene Einmessung.
        </div>
        <details>
          <summary className="am-hint">Bericht je Lautsprecher (gerechnet/geschätzt, nicht gemessen)</summary>
          <table className="am-hint" aria-label="Lautsprecher-Bericht (gerechnet)" style={{ fontSize: 11, borderCollapse: 'collapse' }}>
            <thead><tr><th>ID</th><th>X m</th><th>Y m</th><th>Azimut° ber.</th><th>Abstand m ber.</th>
              <th>Kanal</th><th>größte Lücke° ber.</th><th>Laufzeit ms theor.</th></tr></thead>
            <tbody>{report.rows.map((r) => <tr key={r.id}>
              <td>{r.id}</td><td>{r.xM.toFixed(2)}</td><td>{r.yM.toFixed(2)}</td><td>{r.azimuthDeg.toFixed(1)}</td>
              <td>{r.distanceM.toFixed(2)}</td><td>{r.outputChannel === null ? '–' : r.outputChannel + 1}</td>
              <td>{r.largestAdjacentGapDeg === null ? '–' : r.largestAdjacentGapDeg.toFixed(1)}</td>
              <td>{r.theoreticalDelayMs.toFixed(2)}</td>
            </tr>)}</tbody>
          </table>
          <div className="am-hint">Laufzeit = Abstand / {report.soundSpeedMps} m/s (Freifeld), ohne Geräte-/Netzlatenz. Keine Messung im Raum.</div>
        </details>
        {editing && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'end' }}>
          <label className="am-lbl">Lautsprecher
            <select className="am-sel" aria-label="Lautsprecher bearbeiten" value={editing.id}
              onChange={(e) => setEditingId(e.target.value)}>
              {layout.speakers.map((s) => <option key={s.id} value={s.id}>{s.id} · {s.kind}</option>)}
            </select>
          </label>
          {(['x', 'y'] as const).map((axis) => <label className="am-lbl" key={axis}>{axis.toUpperCase()} (m)
            <input className="am-sel" type="number" step={0.01} disabled={disabled} style={{ width: 75, display: 'block' }}
              aria-label={`Lautsprecher ${axis.toUpperCase()} in Metern`}
              value={Number(editing.positionM[axis].toFixed(3))}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (e.target.value.trim() === '' || !Number.isFinite(n)) return;
                commit((old) => editSpeaker(old, editing.id, { ...editing.positionM, [axis]: n }));
              }}/>
          </label>)}
          <label className="am-lbl">Ausgang
            <input className="am-sel" type="number" min={1} max={256} step={1} disabled={disabled}
              aria-label="Ausgangskanal" style={{ width: 60, display: 'block' }}
              value={editing.outputChannel === null ? '' : editing.outputChannel + 1}
              onChange={(e) => {
                const v = e.target.value.trim();
                const n = Number(v);
                if (v !== '' && (!Number.isSafeInteger(n) || n < 1 || n > 256)) return;
                commit((old) => ({ ...old, deviceMap: { ...old.deviceMap, [editing.id]: v === '' ? null : n - 1 } }));
              }}/>
          </label>
          {editing.role === 'satellite' && <label className="am-lbl">
            <input type="checkbox" disabled={disabled} aria-label="Lautsprecher stumm"
              checked={room.muted?.[editing.id] === true}
              onChange={(e) => commit((old) => setSpeakerMuted(old, editing.id, e.target.checked))}/> stumm
          </label>}
          {editing.role === 'satellite' && <label className="am-lbl">
            <input type="checkbox" disabled={disabled} aria-label="Lautsprecher solo (max. −6 dB)"
              checked={room.soloId === editing.id}
              onChange={(e) => commit((old) => setSpeakerSolo(old, e.target.checked ? editing.id : null))}/> solo
          </label>}
          {editing.kind !== 'anchor' && <label className="am-lbl">
            <input type="checkbox" disabled={disabled} aria-label="Korrektur sperren"
              checked={editing.kind === 'locked'}
              onChange={(e) => commit((old) => setSpeakerLocked(old, editing.id, e.target.checked, editing.positionM))}/> sperren
          </label>}
        </div>}
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="am-tg" disabled={disabled}
            title="Auto-Plan neu berechnen; gesperrte Korrekturen bleiben"
            onClick={() => commit(recomputeRoom)}>NEU BERECHNEN</button>
          <button type="button" className="am-tg" disabled={disabled}
            title="Alle Korrekturen verwerfen (Anker und Ausgänge bleiben)"
            onClick={() => commit(resetRoom)}>RESET</button>
          <button type="button" className="am-tg" onClick={() => setShowTable((x) => !x)}>
            LS KOORDINATEN {showTable ? '▴' : '▾'}
          </button>
        </div>
        {showTable && <div style={{ maxHeight: 230, overflow: 'auto', fontSize: 11 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th>LS</th><th>Art</th><th>X</th><th>Y</th><th>Ausgang</th></tr></thead>
            <tbody>{layout.speakers.map((s) => <tr key={s.id}>
              <td>{s.id}</td><td>{s.kind}</td><td>{s.positionM.x.toFixed(2)}</td><td>{s.positionM.y.toFixed(2)}</td>
              <td>{s.outputChannel === null ? '–' : s.outputChannel + 1}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        <SpatialDevicePanel room={room} disabled={disabled}
          onChange={(change) => commit((old) => ({ ...old, output: change(old.output) }))}/>
        <SpatialExportPanel room={room} demo={demo}/>
        <button type="button" className="am-tg" onClick={() => setVisualizerOpen(true)}>
          VISUALISIEREN · VIRTUELLER RAUM
        </button>
        {onLayoutChange && <button type="button" className="am-tg" disabled={disabled}
          onClick={() => onLayoutChange(`${room.satellites}.${room.subs}`)}>
          SPATIAL-SETUP ÜBERNEHMEN
        </button>}
        <button type="button" className="am-tg" disabled title="Messmikrofon, Ausgangsrouting und Mess-Engine noch nicht verifiziert">
          EINMESSUNG STARTEN · NOCH NICHT VERFÜGBAR
        </button>
        <div className="am-hint">Sicherer Kanal-Testplan vorbereitet ({createChannelProbeSchedule(layout.plan).length} Kanäle).
          Kein Testton und keine Änderung des DJ-Stereo-Masters.</div>
      </>}
    </>}
    {visualizerOpen && <SpatialLiveVisualizer room={room} layout={layout} frame={meterFrame}
      sources={sources.map((src) => ({ id: src.id, name: src.name,
        positionM: livePositions?.[src.id] ?? room.sources[src.id] ?? { x: 0, y: 0 },
        moving: !!livePositions?.[src.id] }))}
      onClose={() => setVisualizerOpen(false)}/>}
  </div>;
}
