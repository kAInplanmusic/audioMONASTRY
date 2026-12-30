import React, { useCallback, useEffect, useRef, useState } from 'react';
import { webRTCManager, type ConnectionState } from '../utils/WebRTCManager';

type Phase = 'quiet' | 'reconnecting' | 'lost' | 'denied' | 'restored';

/** Kurze Aussetzer bleiben still, sonst flackert das Band. */
const GRACE_MS = 2_000;
const LOST_MS = 30_000;
const RESTORED_MS = 4_000;

function useConnectionPhase(): { phase: Phase; retry: () => void } {
  const [phase, setPhase] = useState<Phase>('quiet');
  const timers = useRef<number[]>([]);
  const clear = useCallback(() => { timers.current.forEach((t) => window.clearTimeout(t)); timers.current = []; }, []);
  const later = useCallback((next: Phase, ms: number) => { timers.current.push(window.setTimeout(() => setPhase(next), ms)); }, []);

  useEffect(() => {
    let down = false;
    const off = webRTCManager.onConnectionState((state: ConnectionState) => {
      if (state === 'reconnecting') {
        // Jeder Fehlversuch meldet sich erneut; die Uhr läuft ab dem ersten.
        if (down) return;
        down = true;
        clear();
        later('reconnecting', GRACE_MS);
        later('lost', LOST_MS);
        return;
      }
      down = state !== 'online';
      clear();
      if (state === 'denied') setPhase('denied');
      else if (state === 'stopped') setPhase('lost');
      else {
        setPhase((p) => (p === 'quiet' ? p : 'restored'));
        later('quiet', RESTORED_MS);
      }
    });
    return () => { off(); clear(); };
  }, [clear, later]);

  const retry = useCallback(() => {
    clear();
    setPhase('reconnecting');
    later('lost', LOST_MS);
    webRTCManager.reconnectNow();
  }, [clear, later]);

  return { phase, retry };
}

/** Sagt, wenn die Verbindung zum Studio weg ist, was das bedeutet und was man tun kann. */
export function ConnectionBanner(): React.ReactElement {
  const { phase, retry } = useConnectionPhase();
  return (
    <div className="am-conn" data-connection={phase}>
      {/* Steht immer im Dokument, sonst sagen Screenreader den ersten Text nicht an. */}
      <div role="status" className={phase === 'restored' ? 'am-ok' : undefined}>
        {phase === 'reconnecting' && <><b>Verbindung unterbrochen.</b><span>Änderungen kommen gerade nicht an. Wir verbinden neu …</span></>}
        {phase === 'restored' && 'Wieder verbunden.'}
      </div>
      {phase === 'lost' && (
        <div role="alert">
          <b>Keine Verbindung zum Studio.</b><span>Änderungen kommen nicht an. Prüf dein Internet.</span>
          <button type="button" onClick={retry}>Neu verbinden</button>
        </div>
      )}
      {phase === 'denied' && (
        <div role="alert">
          <b>Du bist nicht angemeldet.</b><span>Melde dich an, um mitzumachen.</span>
          <a href="/login">Anmelden</a>
        </div>
      )}
    </div>
  );
}
