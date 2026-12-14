/**
 * TODO 2.6 I2: Count-in für Aufnahmen (recordMONK, voiceMONK, instruMONK).
 *
 * - Einstellung `countInBars` (0 = aus, 1, 2) liegt im Session-Plugin-Stand
 *   des jeweiligen Plugins; das Terminal schreibt sie mit seinem übrigen Stand
 *   (writePluginSettings ist haltergebunden). Nichts auf dem Gerät.
 * - Der Vorzähler läuft im v2SinkProcessor (V2Metronome) aus der Transport-Uhr
 *   und klingt nur im lokalen Monitor dieses Nutzers – auch bei ausgeschaltetem
 *   Metronom. Der Aufnahmestart kommt als Meldung des Audio-Threads genau auf
 *   der Eins nach dem Vorzähler (kein setTimeout).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { countInDisplay, sanitizeCountInBars, type CountInBars } from '../../core/audio/live/countIn';
import type { CountInSinkEvent } from '../../core/audio/backends/V2LiveSink';
import { AmSeg } from './amUi';

export interface CountInStart {
  /** Hörbarer Frame der Eins (null: ohne Vorzähler gestartet). */
  frame: number | null;
  timeSec: number | null;
}

export function useCountIn(initialBars: unknown) {
  const [bars, setBarsRaw] = useState<CountInBars>(() => sanitizeCountInBars(initialBars));
  const [count, setCount] = useState(0);
  const [counting, setCounting] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const activeRef = useRef(false);

  const setBars = useCallback((v: unknown) => setBarsRaw(sanitizeCountInBars(v)), []);

  const cancel = useCallback(() => {
    if (!activeRef.current) return;
    activeRef.current = false;
    audioEngine.v2LiveSink.cancelCountIn();
    setCounting(false);
    setCount(0);
  }, []);

  /** Startet `onStart` sofort (aus) bzw. auf der Eins nach dem Vorzähler. */
  const run = useCallback((onStart: (start: CountInStart) => void, onCancelled?: () => void) => {
    setHint(null);
    if (bars === 0) { onStart({ frame: null, timeSec: null }); return; }
    activeRef.current = true;
    setCounting(true);
    const ok = audioEngine.v2LiveSink.startCountIn(bars, (ev: CountInSinkEvent) => {
      if (!activeRef.current) return;
      if (ev.state === 'beat') { setCount(countInDisplay(ev.remaining, ev.beatsPerBar)); return; }
      activeRef.current = false;
      setCounting(false);
      setCount(0);
      if (ev.state === 'done') onStart({ frame: ev.frame, timeSec: ev.timeSec });
      else if (ev.state === 'no-transport') {
        setHint('Transport läuft nicht – Vorzähler braucht die laufende Transport-Uhr');
        onCancelled?.();
      } else onCancelled?.();
    });
    if (!ok) {
      activeRef.current = false;
      setCounting(false);
      setHint('Audio-Sink nicht bereit – kein Vorzähler');
      onCancelled?.();
    }
  }, [bars]);

  useEffect(() => () => { if (activeRef.current) { activeRef.current = false; audioEngine.v2LiveSink.cancelCountIn(); } }, []);

  return { bars, setBars, count, counting, hint, run, cancel };
}

const OPTIONS = [['0', 'AUS'], ['1', '1 TAKT'], ['2', '2 TAKTE']] as const;

/** Auswahl + sichtbarer Vorzähler (4-3-2-1). */
export function CountInControl(props: {
  bars: CountInBars;
  onChange: (bars: CountInBars) => void;
  count: number;
  counting: boolean;
  hint: string | null;
  disabled?: boolean;
}): React.ReactElement {
  return (
    <div className="am-countin" data-testid="count-in">
      <span className="am-mono">COUNT-IN</span>
      <AmSeg
        label="Count-in"
        options={OPTIONS}
        value={String(props.bars) as '0' | '1' | '2'}
        disabled={props.disabled || props.counting}
        onChange={(v) => props.onChange(sanitizeCountInBars(Number(v)))}
      />
      {props.counting && (
        <span className="am-mono" aria-live="assertive" data-testid="count-in-display" style={{ fontSize: 20, fontWeight: 700 }}>
          {props.count > 0 ? props.count : '…'}
        </span>
      )}
      {props.hint && <span className="am-hint am-mono">{props.hint}</span>}
    </div>
  );
}
