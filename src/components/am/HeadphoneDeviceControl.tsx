/**
 * TODO 5.2 / G7: Kopfhörer-Geräteauswahl im Bereich „Dein Monitor“.
 * Privat je Nutzer, nur Arbeitsspeicher. Legt nur den eigenen Binaural-Monitor
 * (🎧 3D) auf das gewählte Gerät; der Main-Monitor bleibt auf seinem Gerät.
 * Ein aktives eigenes Gerät wird als `cueSink` an `MonitorSinkWarning` gegeben.
 */
import React, { useEffect, useState } from 'react';
import * as Tone from '../../core/audio/compat/nativeAudioKit';
import {
  getHeadphoneSelection, selectHeadphoneOutput, subscribeHeadphoneSelection, watchHeadphoneOutputs,
  type HeadphoneSelectionState,
} from '../../audio/spatial/headphoneDeviceSelection';
import { MonitorSinkWarning, headphoneCueSink } from '../AudioSinkWarning';

export function useHeadphoneSelection(): HeadphoneSelectionState {
  const [s, setS] = useState(getHeadphoneSelection);
  useEffect(() => {
    const unsubscribe = subscribeHeadphoneSelection(setS);
    const unwatch = watchHeadphoneOutputs();
    return () => { unsubscribe(); unwatch(); };
  }, []);
  return s;
}

export function HeadphoneDeviceControl({ mainHolder }: { mainHolder: boolean }): React.ReactElement {
  const s = useHeadphoneSelection();
  const ctx = (Tone.context as unknown as { rawContext?: AudioContext } | undefined)?.rawContext ?? null;
  const cueSink = s.activeId ? headphoneCueSink(ctx, s.activeId) : undefined;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-testid="headphone-device-control">
      {s.supported ? (
        <select className="am-sel" aria-label="Kopfhörergerät (🎧 3D)" value={s.selectedId ?? ''}
          title={mainHolder
            ? 'Eigenes Gerät für 🎧 3D. Der DJ-Cue bleibt im Monitor-Mix auf dem Main-Monitor-Gerät.'
            : 'Eigenes Gerät für 🎧 3D – privat, Main-Monitor bleibt auf seinem Gerät'}
          onChange={(e) => selectHeadphoneOutput(e.target.value || null)}>
          <option value="">Kopfhörer: Standard</option>
          {s.devices.map((d) => <option key={d.deviceId} value={d.deviceId}>{d.label}</option>)}
        </select>
      ) : (
        <span className="am-hint" role="note" data-testid="headphone-unsupported">
          Kopfhörer-Geräteauswahl: dieser Browser kann kein eigenes Ausgabegerät (setSinkId) – 🎧 3D folgt dem Monitor-Ausgang.
        </span>
      )}
      {s.notice ? <span className="am-hint" role="status" data-testid="headphone-notice">{s.notice}</span> : null}
      <MonitorSinkWarning cueSink={cueSink} />
    </span>
  );
}
