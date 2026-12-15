/**
 * TODO 5.2: Schalter „Kopfhörer 3D“ + eigene Lautstärke im Bereich „Dein Monitor“.
 * Privat je Nutzer (nur Arbeitsspeicher). Ausgabe folgt dem Monitor-Gerät
 * (AudioContext-Ausgang aus den Einstellungen); aus = sicherer Stereo-Bypass.
 */
import React, { useEffect, useState } from 'react';
import { getBinauralMonitorSettings, setBinauralMonitorSettings, subscribeBinauralMonitorSettings } from '../../audio/spatial/binauralMonitorSettings';

export function BinauralMonitorControl(): React.ReactElement {
  const [s, setS] = useState(getBinauralMonitorSettings);
  useEffect(() => subscribeBinauralMonitorSettings(setS), []);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-testid="binaural-monitor-control">
      <label className="am-lbl" title="Virtuelle Lautsprecher per HRIR (MIT KEMAR) – privat, nicht auf Main/PA">
        <input type="checkbox" checked={s.enabled} aria-label="Kopfhörer 3D (Binaural)"
          onChange={(e) => setBinauralMonitorSettings({ enabled: e.target.checked })} /> 🎧 3D
      </label>
      {s.enabled ? <input type="range" min={0} max={1} step={0.01} value={s.volume}
        aria-label="Kopfhörerlautstärke" style={{ width: 64 }}
        onChange={(e) => setBinauralMonitorSettings({ volume: Number(e.target.value) })} /> : null}
    </span>
  );
}
