/**
 * TODO 5.2: Schalter „Kopfhörer 3D“, eigene Lautstärke, Raumanteil und Kopfprofil
 * im Bereich „Dein Monitor“. Privat je Nutzer. Ausgabe folgt dem Monitor-Gerät
 * (AudioContext-Ausgang aus den Einstellungen); aus = sicherer Stereo-Bypass.
 */
import React, { useEffect, useState } from 'react';
import { getBinauralMonitorSettings, loadHeadProfile, setBinauralMonitorSettings, subscribeBinauralMonitorSettings } from '../../audio/spatial/binauralMonitorSettings';
import { pickUserBinaryFile, type UserFileType } from '../../utils/userExport';

const SOFA_FILE: UserFileType = { description: 'Kopfprofil (SOFA)', accept: { 'application/x-hdf5': ['.sofa'] } };
const MAX_SOFA_BYTES = 60_000_000;

export function BinauralMonitorControl(): React.ReactElement {
  const [s, setS] = useState(getBinauralMonitorSettings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => subscribeBinauralMonitorSettings(setS), []);

  const chooseHead = async (): Promise<void> => {
    setError('');
    if (s.head) { setBinauralMonitorSettings({ head: null }); return; }
    setBusy(true);
    try {
      const picked = await pickUserBinaryFile(SOFA_FILE, MAX_SOFA_BYTES);
      if (picked) await loadHeadProfile(picked.name, picked.data);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Datei nicht lesbar');
    } finally { setBusy(false); }
  };

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }} data-testid="binaural-monitor-control">
      <label className="am-lbl" title="Virtuelle Lautsprecher über Kopfhörer – privat, nicht auf Main/PA">
        <input type="checkbox" checked={s.enabled} aria-label="Kopfhörer 3D (Binaural)"
          onChange={(e) => setBinauralMonitorSettings({ enabled: e.target.checked })} /> 🎧 3D
      </label>
      {s.enabled ? (
        <>
          <input type="range" min={0} max={1} step={0.01} value={s.volume}
            aria-label="Kopfhörerlautstärke" style={{ width: 64 }}
            onChange={(e) => setBinauralMonitorSettings({ volume: Number(e.target.value) })} />
          <label className="am-lbl" title="Entfernung der Lautsprecher, erste Reflexionen und kurzer Nachhall aus dem Raumplan">
            Raum <input type="range" min={0} max={1} step={0.05} value={s.room} aria-label="Raumanteil im Kopfhörer" style={{ width: 56 }}
              onChange={(e) => setBinauralMonitorSettings({ room: Number(e.target.value) })} />
          </label>
          <button type="button" className="am-tg" disabled={busy} onClick={() => { void chooseHead(); }}
            aria-label={s.head ? `Kopfprofil ${s.headName ?? ''} entfernen` : 'Eigenes Kopfprofil laden (SOFA)'}
            title={s.head ? 'Zurück zum Standardkopf' : 'Eigene Kopfmessung laden (SOFA). Bleibt nur bis zum Neuladen im Speicher.'}>
            {s.head ? `Kopf: ${(s.headName ?? '').slice(0, 14)} ×` : 'Kopf: Standard'}
          </button>
          {error ? <span className="am-hint" role="alert">{error}</span> : null}
        </>
      ) : null}
    </span>
  );
}
