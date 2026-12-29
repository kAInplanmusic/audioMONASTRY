import React, { useEffect, useMemo, useRef, useState } from 'react';
import { setCalibration, type SpatialCalibration, type SpatialOutputDevice, type SpatialOutputDevices } from '../../core/spatial/v2/deviceProfile';
import type { SpatialOutputConfig } from '../../core/spatial/v2/outputAdapter';
import {
  MAX_POSITIONS, measurementToCsv, parseMicCalibration, runRoomMeasurement, SWEEP_LEVELS_DBFS,
  type MeasureChannel, type MeasurementResult, type MeasureProgress, type MeasureRig, type MicCalibration,
} from '../../core/spatial/v2/roomMeasurement';
import { spatialDevicePlayback } from '../../audio/spatial/spatialDevicePlayback';
import { WebAudioMeasureRig } from '../../audio/spatial/webAudioMeasureRig';
import { WebAudioSpatialOutput } from '../../audio/spatial/webAudioSpatialOutput';
import { enumerateMediaDevices, onMediaDeviceChange } from '../../utils/mediaDevices';
import { pickUserTextFile, saveTextToUserFile } from '../../utils/userExport';

const CAL_FILE = { description: 'Mikrofon-Kalibrierdatei', accept: { 'text/plain': ['.txt', '.frd', '.cal'] } };
const CHECKS = ['Verstärker sind leise gestellt', 'Niemand steht direkt vor einem Lautsprecher, Gehörschutz liegt bereit',
  'Das Mikrofon steht am Hörplatz auf Ohrhöhe', 'Ich kann jederzeit ABBRECHEN drücken'] as const;

export type OpenMeasureRig = (device: SpatialOutputDevice, config: SpatialOutputConfig, micId: string) => Promise<MeasureRig & { close(): Promise<void> }>;
const openBrowserRig: OpenMeasureRig = (device, config, micId) => WebAudioMeasureRig.open(new WebAudioSpatialOutput(device), config, micId);

/**
 * Einmess-Assistent (TODO 5.5): Mikrofon → Sicherheits-Checkliste → Messung → Vorschlag.
 * Übernommen wird nur auf Knopfdruck; danach jederzeit A/B und Verwerfen.
 */
export function SpatialCalibrationPanel({ device, config, channels, calibration, disabled, onChange, openRig = openBrowserRig }: {
  device: SpatialOutputDevice;
  /** Fertig ausgehandelter Ausgang; `null` = Gerät oder Anschlüsse noch nicht bestätigt. */
  config: SpatialOutputConfig | null;
  channels: readonly MeasureChannel[];
  calibration: SpatialCalibration | undefined;
  disabled: boolean;
  onChange: (change: (old: SpatialOutputDevices | undefined) => SpatialOutputDevices) => void;
  openRig?: OpenMeasureRig;
}) {
  const [open, setOpen] = useState(false);
  const [mics, setMics] = useState<{ id: string; label: string }[]>([]);
  const [micId, setMicId] = useState('');
  const [micCal, setMicCal] = useState<{ name: string; calibration: MicCalibration } | null>(null);
  const [checks, setChecks] = useState<boolean[]>(CHECKS.map(() => false));
  const [level, setLevel] = useState<number>(-30);
  const [positions, setPositions] = useState(1);
  const [progress, setProgress] = useState<MeasureProgress | null>(null);
  const [waiting, setWaiting] = useState<{ position: number; go: () => void } | null>(null);
  const [running, setRunning] = useState(false);
  const [measured, setMeasured] = useState<{ scope: string; result: MeasurementResult } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // Ein Ergebnis gilt nur für genau diese Verkabelung und Aufstellung.
  const scope = useMemo(() => JSON.stringify([device.deviceId, config, channels]), [device.deviceId, config, channels]);
  const result = measured?.scope === scope ? measured.result : null;

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const refresh = () => { void enumerateMediaDevices().then((list) => {
      if (alive) setMics(list.filter((d) => d.kind === 'audioinput' && d.deviceId).map((d, i) => ({ id: d.deviceId, label: d.label || `Mikrofon ${i + 1}` })));
    }); };
    refresh();
    const off = onMediaDeviceChange(refresh);
    return () => { alive = false; off?.(); };
  }, [open]);
  useEffect(() => () => abortRef.current?.abort(), [scope, disabled]);

  const loadCalibration = async () => {
    try {
      const picked = await pickUserTextFile(CAL_FILE);
      if (!picked) return;
      const parsed = parseMicCalibration(picked.text);
      if (parsed.ok) { setMicCal({ name: picked.name, calibration: parsed.calibration }); setNotice(null); } else setNotice(`Kalibrierdatei abgelehnt: ${parsed.reason}`);
    } catch (e) { setNotice(`Kalibrierdatei nicht lesbar: ${(e as Error).message}`); }
  };

  const measure = async () => {
    if (!config || running || disabled || checks.includes(false)) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setRunning(true); setNotice(null); setMeasured(null);
    // Gerät gehört während der Messung nur der Messung.
    spatialDevicePlayback.stop('Musik für die Einmessung gestoppt.');
    let rig: Awaited<ReturnType<OpenMeasureRig>> | null = null;
    try {
      rig = await openRig(device, config, micId);
      abort.signal.throwIfAborted();
      const measurement = await runRoomMeasurement({ rig, channels, positions, peakDbfs: level, mic: micCal?.calibration ?? null, signal: abort.signal, onProgress: setProgress,
        nextPosition: (position) => (position === 1 ? Promise.resolve() : new Promise<void>((resolve) => {
          const go = () => { abort.signal.removeEventListener('abort', go); setWaiting(null); resolve(); };
          abort.signal.addEventListener('abort', go);
          setWaiting({ position, go });
        })) });
      setMeasured({ scope, result: measurement });
      if (!measurement.proposal) setNotice('Kein Vorschlag: nicht alle Satelliten wurden verlässlich gemessen. Hinweise in der Tabelle prüfen.');
    } catch (e) { setNotice(abort.signal.aborted ? 'Messung abgebrochen.' : `Messung gestoppt: ${(e as Error).message}`); } finally {
      await rig?.close().catch(() => undefined);
      if (abortRef.current === abort) abortRef.current = null;
      setRunning(false); setProgress(null); setWaiting(null);
    }
  };
  const save = async () => {
    if (!result) return;
    try { await saveTextToUserFile(measurementToCsv(result), `spatialmonk-einmessung-${new Date().toISOString().slice(0, 10)}.csv`, { description: 'CSV-Bericht', accept: { 'text/csv': ['.csv'] } }); }
    catch (e) { setNotice(`Export fehlgeschlagen: ${(e as Error).message}`); }
  };
  const blocked = disabled ? 'Nur für den Halter.' : !config ? 'Erst das Gerät prüfen und alle Kanäle am Lautsprecher bestätigen.' : checks.includes(false) ? 'Checkliste abhaken.' : null;

  return <section aria-label="Einmessen" style={{ display: 'grid', gap: 6 }}>
    {calibration && <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
      <button type="button" className="am-tg" aria-pressed={calibration.enabled} disabled={disabled}
        onClick={() => onChange((old) => setCalibration(old!, { ...calibration, enabled: !calibration.enabled }))}>
        KORREKTUR {calibration.enabled ? 'AN (B)' : 'AUS (A)'}</button>
      <button type="button" className="am-tg" disabled={disabled} onClick={() => onChange((old) => setCalibration(old!, null))}>KORREKTUR VERWERFEN</button>
    </div>}
    <button type="button" className="am-tg" aria-expanded={open} onClick={() => { if (!running) setOpen((x) => !x); }}>EINMESSEN {open ? '▴' : '▾'}</button>
    {open && <>
      <label className="am-lbl">Mikrofon
        <select className="am-sel" aria-label="Messmikrofon" value={micId} disabled={running} style={{ display: 'block', width: '100%' }} onChange={(e) => setMicId(e.target.value)}>
          <option value="">Standard-Mikrofon</option>
          {mics.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="am-tg" disabled={running} onClick={() => { void loadCalibration(); }}>KALIBRIERDATEI LADEN</button>
        {micCal && <button type="button" className="am-tg" disabled={running} onClick={() => setMicCal(null)}>OHNE DATEI</button>}
        <span className="am-hint">{micCal ? `Messmikrofon mit ${micCal.name}: Oktavbänder.` : 'Normales Mikrofon: nur relative Pegel und drei grobe Bänder.'}</span>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <label className="am-lbl">Messpegel
          <select className="am-sel" aria-label="Messpegel" value={level} disabled={running} style={{ display: 'block' }} onChange={(e) => setLevel(Number(e.target.value))}>
            {SWEEP_LEVELS_DBFS.map((l) => <option key={l} value={l}>{l} dBFS</option>)}
          </select>
        </label>
        <label className="am-lbl">Mikrofonpositionen
          <select className="am-sel" aria-label="Mikrofonpositionen" value={positions} disabled={running} style={{ display: 'block' }} onChange={(e) => setPositions(Number(e.target.value))}>
            {Array.from({ length: MAX_POSITIONS }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
          </select>
        </label>
      </div>
      <fieldset style={{ border: 0, padding: 0, margin: 0, display: 'grid', gap: 2 }}>
        <legend className="am-lbl">Sicherheit</legend>
        {CHECKS.map((text, i) => <label className="am-lbl" key={text}>
          <input type="checkbox" checked={checks[i]} disabled={running} onChange={(e) => setChecks((old) => old.map((v, k) => (k === i ? e.target.checked : v)))}/> {text}</label>)}
      </fieldset>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <button type="button" className="am-tg" disabled={!!blocked || running} onClick={() => { void measure(); }}>MESSUNG STARTEN</button>
        {running && <button type="button" className="am-tg" onClick={() => abortRef.current?.abort()}>ABBRECHEN</button>}
        {waiting && <button type="button" className="am-tg" onClick={waiting.go}>MIKROFON STEHT AN POSITION {waiting.position}</button>}
        <span className="am-hint" role="status" aria-label="Messstatus">{running
          ? waiting ? `Mikrofon an Position ${waiting.position} stellen.` : progress ? `Position ${progress.position}/${progress.positions}, Kanal ${progress.channel}/${progress.channels}, Durchgang ${progress.repeat}` : 'Gerät und Mikrofon werden geöffnet.'
          : blocked}</span>
      </div>
      {result && <>
        <div style={{ maxHeight: 260, overflow: 'auto', fontSize: 11 }}>
          <table aria-label="Messergebnis" style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead><tr><th>Kanal</th><th>Lautsprecher</th><th>Laufzeit ms</th><th>Pegel dB</th><th>Polarität</th>{result.bandNames.map((b) => <th key={b}>{b}</th>)}<th>Hinweis</th></tr></thead>
            <tbody>{result.speakers.map((s) => <tr key={s.id} style={s.valid && !s.notes.length ? undefined : { color: 'var(--warn)' }}>
              <td>{s.id}</td><td>{s.speaker}</td><td>{s.delayMs === null ? '–' : s.delayMs.toFixed(2)}</td><td>{s.levelDb === null || s.role === 'subwoofer' ? '–' : s.levelDb.toFixed(1)}</td>
              <td>{s.polarity === null ? '–' : s.polarity === 1 ? '+' : '−'}</td>
              {result.bandNames.map((b, i) => <td key={b}>{s.bandsDb[i] === undefined ? '–' : s.bandsDb[i].toFixed(0)}</td>)}
              <td>{s.notes.join('; ') || (s.valid ? 'ok' : 'ungültig')}</td>
            </tr>)}</tbody>
          </table>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className="am-tg" disabled={disabled || !result.proposal}
            onClick={() => onChange((old) => setCalibration(old!, result.proposal))}>VORSCHLAG ÜBERNEHMEN</button>
          <button type="button" className="am-tg" onClick={() => { void save(); }}>MESSUNG CSV</button>
        </div>
      </>}
      <div className="am-hint">Gemessen werden Laufzeit, Pegel (relativ) und Polarität, kein absoluter Schalldruck. Die Korrektur macht nichts lauter, wirkt nur auf dieses Gerät und lässt sich jederzeit abschalten oder verwerfen.</div>
    </>}
    {notice && <div role="alert" className="am-hint" style={{ color: 'var(--warn)' }}>{notice}</div>}
  </section>;
}
