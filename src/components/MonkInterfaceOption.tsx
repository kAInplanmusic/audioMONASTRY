/**
 * TODO 5.3: „MONK Interface“ (virtuelle Mehrkanal-Soundkarte) in den Soundkarten-Listen.
 * Der Eintrag erscheint, solange das Programm auf diesem Rechner antwortet oder gewählt ist.
 */
import React, { useSyncExternalStore } from 'react';
import { MONK_INTERFACE_ID, monkInterface, type MonkInterfaceState } from '../audio/spatial/monkInterface';

const useMonkInterface = (): MonkInterfaceState => useSyncExternalStore(monkInterface.subscribe, monkInterface.getState);

export function MonkInterfaceOption(): React.ReactElement | null {
  const s = useMonkInterface();
  if (!s.available && !s.enabled) return null;
  return <option value={MONK_INTERFACE_ID}>MONK Interface{s.available ? '' : ' (nicht gestartet)'}</option>;
}

export function MonkInterfaceStatus(): React.ReactElement | null {
  const s = useMonkInterface();
  if (!s.enabled) return null;
  const text = s.status === 'connected' ? `verbunden, ${s.channels} Kanäle${s.latencyMs === null ? '' : `, ${Math.round(s.latencyMs)} ms`}`
    : !s.available ? 'bitte das Programm „MONK Interface“ auf diesem Rechner starten'
    : s.notice ?? (s.status === 'connecting' ? 'verbindet' : 'bereit, startet mit dem Studio-Ton');
  return (
    <p className="text-[10px] text-lime-400 mt-1 font-mono" role="status" data-testid="monk-interface-status">
      MONK Interface: {text}. Zu hören ist weiter das bisherige Gerät.
    </p>
  );
}
