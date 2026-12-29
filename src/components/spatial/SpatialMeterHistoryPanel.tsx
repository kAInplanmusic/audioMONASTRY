import React, { useEffect, useRef, useState } from 'react';
import { spatialMeterBridge } from '../../core/spatial/v2/meterBridge';
import { meterHistoryFileName, meterHistoryToCsv, METER_HISTORY_S, SpatialMeterHistory, type ChannelHistory } from '../../core/spatial/v2/meterHistory';
import { roomMonitorPlan } from '../../core/spatial/v2/roomMonitorPlan';
import type { SpatialRoomSetup } from '../../core/spatial/v2/roomSetup';
import { saveTextToUserFile } from '../../utils/userExport';

const FLOOR_DB = -60;
/** Linie der Spitzenwerte je Sekunde, −60 bis 0 dBFS. */
const line = (c: ChannelHistory) => c.peaksDb.flatMap((p, i) =>
  p === null ? [] : [`${i},${(-20 * Math.max(FLOOR_DB, Math.min(0, p)) / -FLOOR_DB).toFixed(1)}`]).join(' ');

/** Messverlauf der letzten 60 Sekunden je Lautsprecher, mit Export. */
export function SpatialMeterHistoryPanel({ room }: { room: SpatialRoomSetup }) {
  const history = useRef<SpatialMeterHistory | null>(null);
  history.current ??= new SpatialMeterHistory();
  const [shown, setShown] = useState(() => new SpatialMeterHistory().snapshot());
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const h = history.current!;
    const off = spatialMeterBridge.subscribe((f) => h.add(f));
    const timer = setInterval(() => setShown(h.snapshot()), 1000);
    return () => { off(); clearInterval(timer); };
  }, []);
  const ids = roomMonitorPlan(room)?.speakerIds ?? [];
  const save = async () => {
    const name = meterHistoryFileName();
    try {
      const r = await saveTextToUserFile(meterHistoryToCsv(history.current!.snapshot(), ids, room), name,
        { description: 'CSV-Bericht', accept: { 'text/csv': ['.csv'] } });
      setNotice(r === 'cancelled' ? 'Export abgebrochen.' : `Gespeichert: ${name}`);
    } catch (e) { setNotice(`Export fehlgeschlagen: ${(e as Error).message}`); }
  };
  return <details style={{ fontSize: 11 }}>
    <summary>Messverlauf ({shown.seconds} von {METER_HISTORY_S} s)</summary>
    {shown.seconds === 0 ? <p>Noch keine Messwerte.</p> : <div style={{ maxHeight: 220, overflow: 'auto' }}>
      <table aria-label="Messverlauf je Lautsprecher" style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead><tr><th scope="col">Lautsprecher</th><th scope="col">Verlauf</th><th scope="col">Spitze</th><th scope="col">Mittel</th><th scope="col">Hinweis</th></tr></thead>
        <tbody>{shown.channels.map((c, i) => <tr key={i}>
          <th scope="row">{ids[i] ?? `Kanal ${i + 1}`}</th>
          <td><svg viewBox={`0 0 ${METER_HISTORY_S - 1} 20`} width={90} height={18} preserveAspectRatio="none" aria-hidden="true">
            <polyline points={line(c)} fill="none" stroke="#4ade80" strokeWidth={1} vectorEffect="non-scaling-stroke"/></svg></td>
          <td>{c.maxPeakDb} dBFS</td><td>{c.rmsDb} dBFS</td>
          <td>{[c.clippedSeconds && `${c.clippedSeconds} s übersteuert`, c.disconnectedSeconds && `${c.disconnectedSeconds} s getrennt`].filter(Boolean).join(', ')}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
      <button type="button" disabled={shown.seconds === 0} onClick={() => { void save(); }}>DIAGNOSE CSV</button>
      <button type="button" disabled={shown.seconds === 0} onClick={() => { history.current!.clear(); setShown(history.current!.snapshot()); }}>LEEREN</button>
      <span>Aussetzer {shown.underruns}{shown.maxLatencyMs === null ? '' : ` · größter Verzug ${shown.maxLatencyMs} ms`}</span>
      {notice && <span role="status">{notice}</span>}
    </div>
  </details>;
}
