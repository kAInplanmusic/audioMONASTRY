import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  assignPortsInOrder, confirmDevicePort, DEVICE_SAMPLE_RATES, deviceProfileStatus, listSpatialOutputDevices, logicalChannelIds,
  removeOutputProfile, selectOutputDevice, setDevicePort, setDeviceRate, type DeviceSampleRate, type SpatialOutputDevice, type SpatialOutputDevices,
} from '../../core/spatial/v2/deviceProfile';
import { negotiateSpatialOutput, resolveRoomOutputRouting, type SpatialOutputAdapter, type SpatialOutputCapabilities } from '../../core/spatial/v2/outputAdapter';
import { playChannelProbe, PROBE_PEAK_DBFS } from '../../core/spatial/v2/channelProbe';
import { roomMonitorPlan } from '../../core/spatial/v2/roomMonitorPlan';
import type { SpatialRoomSetup } from '../../core/spatial/v2/roomSetup';
import type { MeasureChannel } from '../../core/spatial/v2/roomMeasurement';
import { DEVICE_BLOCK, DEVICE_LEAD_S, spatialDevicePlayback } from '../../audio/spatial/spatialDevicePlayback';
import { WebAudioSpatialOutput } from '../../audio/spatial/webAudioSpatialOutput';
import { SpatialCalibrationPanel, type OpenMeasureRig } from './SpatialCalibrationPanel';
import { enumerateMediaDevices, onMediaDeviceChange } from '../../utils/mediaDevices';

const PROBE_BLOCK = 1024;
const browserAdapter = (device: SpatialOutputDevice, leadS?: number): SpatialOutputAdapter => new WebAudioSpatialOutput(device, undefined, leadS);

/** Lautsprecher-Name je logischem Kanal (SAT-Reihenfolge des Ausgangs, danach Subs). */
function speakerNames(room: SpatialRoomSetup): (string | null)[] {
  const plan = roomMonitorPlan(room);
  if (!plan) return [];
  const names: (string | null)[] = new Array(room.satellites).fill(null);
  resolveRoomOutputRouting(plan, room.satellites).channelMap.forEach((out, bus) => { if (out !== null) names[out] = plan.speakerIds[bus]; });
  return [...names, ...plan.plan.subwoofers.map((s) => s.id)];
}

/**
 * Ausgabegerät für die Lautsprecher: wählen, prüfen, Anschlüsse zuordnen, Kanal für Kanal testen und bestätigen.
 * Danach einmessen und die Musik darüber ausgeben. Geöffnet wird ein Gerät nur auf Klick.
 */
export function SpatialDevicePanel({ room, disabled = false, onChange, createAdapter = browserAdapter, openRig }: {
  room: SpatialRoomSetup;
  disabled?: boolean;
  onChange: (change: (old: SpatialOutputDevices | undefined) => SpatialOutputDevices) => void;
  createAdapter?: (device: SpatialOutputDevice, leadS?: number) => SpatialOutputAdapter;
  openRig?: OpenMeasureRig;
}) {
  const [devices, setDevices] = useState<SpatialOutputDevice[]>([]);
  const [checked, setChecked] = useState<{ scope: string; caps: SpatialOutputCapabilities; safe: boolean } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const playback = useSyncExternalStore(spatialDevicePlayback.subscribe, spatialDevicePlayback.getState);

  const output = room.output;
  const activeKey = output?.activeKey ?? null;
  const profile = activeKey ? output!.profiles[activeKey] : undefined;
  const device = devices.find((d) => d.key === activeKey && !d.blocked) ?? null;
  // Prüfergebnis und Sicherheitsfreigabe gelten nur für genau dieses Gerät und verfallen beim Wechsel, Abziehen oder Sperren.
  const scope = `${activeKey}|${device?.deviceId ?? ''}|${disabled}`;
  const valid = checked?.scope === scope ? checked : null;
  const caps = valid?.caps ?? null;
  const safe = valid?.safe ?? false;
  const channels = useMemo(() => logicalChannelIds(room.satellites, room.subs), [room.satellites, room.subs]);
  const names = useMemo(() => speakerNames(room), [room]);
  const status = profile ? deviceProfileStatus(profile, channels, caps?.maxDiscreteChannels) : null;

  useEffect(() => {
    let alive = true;
    const refresh = () => { void enumerateMediaDevices().then((list) => { if (alive) setDevices(listSpatialOutputDevices(list)); }); };
    refresh();
    const off = onMediaDeviceChange(refresh);
    return () => { alive = false; off?.(); };
  }, []);
  useEffect(() => () => abortRef.current?.abort(), [scope]);

  const probe = async () => {
    if (!device) return;
    setNotice(null);
    try {
      const [cap] = await createAdapter(device).probe();
      setChecked({ scope, caps: cap, safe: false });
      if (cap.maxDiscreteChannels < channels.length)
        setNotice(`Das Gerät hat ${cap.maxDiscreteChannels} Kanäle, gebraucht werden ${channels.length}.`);
    } catch (e) { setChecked(null); setNotice(`Gerät nicht nutzbar: ${(e as Error).message}`); }
  };

  const test = async (channel: string) => {
    if (!device || !caps || !profile || !safe || disabled || testing) return;
    const abort = new AbortController();
    abortRef.current = abort;
    setTesting(channel); setNotice(null);
    try {
      const config = negotiateSpatialOutput({ deviceId: caps.id, logicalChannels: room.satellites, subs: room.subs,
        sampleRate: profile.sampleRate, blockSize: PROBE_BLOCK, channelMap: channels.map((c) => profile.ports[c]?.port ?? null) }, caps);
      await playChannelProbe(createAdapter(device), config, channels.indexOf(channel), abort.signal);
    } catch (e) { setNotice(`Test abgebrochen: ${(e as Error).message}`); } finally {
      if (abortRef.current === abort) abortRef.current = null;
      setTesting(null);
    }
  };

  const measureChannels = useMemo((): MeasureChannel[] => {
    const plan = roomMonitorPlan(room)?.plan;
    const speakers = new Map((plan ? [...plan.satellites, ...plan.subwoofers] : []).map((s) => [s.id, s.positionM]));
    return channels.map((id, index) => {
      const p = speakers.get(names[index] ?? '') ?? room.listenerM;
      return { index, id, speaker: names[index] ?? '–', role: index < room.satellites ? 'satellite' : 'subwoofer',
        distanceM: Math.hypot(p.x - room.listenerM.x, p.y - room.listenerM.y) };
    });
  }, [room, channels, names]);
  /** Ausgehandelter Musik-Ausgang; erst wenn jeder Kanal am Lautsprecher bestätigt ist. */
  const config = useMemo(() => {
    if (!caps || !profile || !status?.ready) return null;
    try {
      return negotiateSpatialOutput({ deviceId: caps.id, logicalChannels: room.satellites, subs: room.subs,
        sampleRate: profile.sampleRate, blockSize: DEVICE_BLOCK, channelMap: channels.map((c) => profile.ports[c]?.port ?? null) }, caps);
    } catch { return null; }
  }, [caps, profile, status?.ready, room.satellites, room.subs, channels]);
  const playing = playback.status !== 'off';

  const canTest = !playing && !!device && !!caps && !!status && safe && !disabled && !testing
    && !status.missing.length && !status.conflicts.length && !status.outOfRange.length;
  const summary = !profile || !status ? null
    : !device ? 'Gerät nicht angeschlossen. Das Profil bleibt gespeichert.'
      : !caps ? 'Gerät noch nicht geprüft.'
        : status.outOfRange.length ? `Anschluss gibt es am Gerät nicht: ${status.outOfRange.join(', ')}`
          : status.conflicts.length ? `Doppelt belegt: ${status.conflicts.join(', ')}`
            : status.missing.length ? `Ohne Anschluss: ${status.missing.join(', ')}`
              : status.unconfirmed.length ? `Noch nicht bestätigt: ${status.unconfirmed.length} von ${channels.length}`
                : `Alle ${channels.length} Kanäle bestätigt.`;

  return <section aria-label="Ausgabegerät" style={{ display: 'grid', gap: 6 }}>
    <label className="am-lbl">Ausgabegerät
      <select className="am-sel" aria-label="Ausgabegerät wählen" value={activeKey ?? ''} disabled={disabled} style={{ width: '100%', display: 'block' }}
        onChange={(e) => {
          const key = e.target.value;
          const picked = devices.find((d) => d.key === key && !d.blocked);
          onChange((old) => selectOutputDevice(old, key ? picked ?? { key, label: old?.profiles[key]?.label ?? key } : null));
        }}>
        <option value="">Virtuell (kein Hardwareausgang)</option>
        {devices.map((d) => <option key={d.deviceId} value={d.blocked ? `gesperrt-${d.deviceId}` : d.key} disabled={!!d.blocked}>
          {d.label}{d.blocked ? ` – ${d.blocked}` : ''}</option>)}
        {Object.entries(output?.profiles ?? {}).filter(([key]) => !devices.some((d) => d.key === key && !d.blocked))
          .map(([key, p]) => <option key={key} value={key}>{p.label} (nicht angeschlossen)</option>)}
      </select>
    </label>
    {profile && status && <>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'end' }}>
        <button type="button" className="am-tg" disabled={disabled || !device || !!testing || playing} onClick={() => { void probe(); }}>GERÄT PRÜFEN</button>
        <label className="am-lbl">Rate
          <select className="am-sel" aria-label="Abtastrate des Geräts" value={profile.sampleRate} disabled={disabled} style={{ display: 'block' }}
            onChange={(e) => onChange((old) => setDeviceRate(old!, Number(e.target.value) as DeviceSampleRate))}>
            {DEVICE_SAMPLE_RATES.map((r) => <option key={r} value={r}>{r / 1000} kHz</option>)}
          </select>
        </label>
        <button type="button" className="am-tg" disabled={disabled} title="Alle Kanäle der Reihe nach auf Anschluss 1, 2, 3 … legen"
          onClick={() => onChange((old) => assignPortsInOrder(old!, channels))}>DER REIHE NACH</button>
        <button type="button" className="am-tg" disabled={disabled} onClick={() => onChange((old) => removeOutputProfile(old!, activeKey!))}>PROFIL LÖSCHEN</button>
      </div>
      <div className="am-hint" role="status" aria-label="Gerätestatus">
        {caps && `${caps.maxDiscreteChannels} Kanäle am Gerät. `}{summary}
      </div>
      <label className="am-lbl">
        <input type="checkbox" checked={safe} disabled={disabled || !caps} onChange={(e) => { if (valid) setChecked({ ...valid, safe: e.target.checked }); }}/>
        {' '}Verstärker sind leise gestellt, niemand steht direkt vor einem Lautsprecher (Testton {PROBE_PEAK_DBFS} dBFS, 1 s)
      </label>
      <div style={{ maxHeight: 260, overflow: 'auto', fontSize: 11 }}>
        <table aria-label="Anschlüsse am Gerät" style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead><tr><th>Kanal</th><th>Lautsprecher</th><th>Anschluss</th><th>Test</th><th>Bestätigt</th></tr></thead>
          <tbody>{channels.map((c, i) => <tr key={c}>
            <td>{c}</td><td>{names[i] ?? '–'}</td>
            <td><input className="am-sel" type="number" min={1} max={256} step={1} disabled={disabled} style={{ width: 56 }}
              aria-label={`Anschluss für ${c}`} value={profile.ports[c] ? profile.ports[c].port + 1 : ''}
              onChange={(e) => {
                const v = e.target.value.trim();
                onChange((old) => setDevicePort(old!, c, v === '' ? null : Number(v) - 1));
              }}/></td>
            <td><button type="button" className="am-tg" aria-label={`Testton auf ${c}`} disabled={!canTest}
              onClick={() => { void test(c); }}>{testing === c ? '…' : 'TEST'}</button></td>
            <td><input type="checkbox" aria-label={`${c} am richtigen Lautsprecher gehört`} disabled={disabled || !profile.ports[c]}
              checked={profile.ports[c]?.confirmed === true}
              onChange={(e) => onChange((old) => confirmDevicePort(old!, c, e.target.checked))}/></td>
          </tr>)}</tbody>
        </table>
      </div>
      {testing && <button type="button" className="am-tg" onClick={() => abortRef.current?.abort()}>TON STOPP</button>}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        {playing
          ? <button type="button" className="am-tg" onClick={() => spatialDevicePlayback.stop()}>MUSIK STOPP</button>
          : <button type="button" className="am-tg" disabled={disabled || !device || !config || !safe || !playback.ready || !!testing}
            onClick={() => { void spatialDevicePlayback.start(createAdapter(device!, DEVICE_LEAD_S), config!, room); }}>MUSIK AUF DIESES GERÄT</button>}
        <span className="am-hint" role="status" aria-label="Musikausgabe">{playback.status === 'playing'
          ? `Läuft auf ${channels.length} Kanälen · Verzug ${playback.latencyMs ?? '–'} ms · Taktausgleich ${playback.driftPpm} ppm · Aussetzer ${playback.underruns + playback.gaps}`
          : playback.status === 'starting' ? 'Gerät wird geöffnet.'
            : !status.ready ? 'Musik erst, wenn alle Kanäle bestätigt sind.' : !playback.ready ? 'Musik läuft, sobald spatialMONK an ist und der Studio-Ton spielt.' : 'Bereit.'}</span>
      </div>
      {playback.notice && <div role="alert" className="am-hint" style={{ color: 'var(--warn)' }}>{playback.notice}</div>}
      {device && <SpatialCalibrationPanel key={activeKey} device={device} config={safe ? config : null} channels={measureChannels}
        calibration={profile.calibration} disabled={disabled || !!testing} onChange={onChange} openRig={openRig}/>}
    </>}
    {notice && <div role="alert" className="am-hint" style={{ color: 'var(--warn)' }}>{notice}</div>}
  </section>;
}
