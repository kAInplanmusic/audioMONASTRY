/** audioMONASTRY · Audio Sink Warning Component
 * Warnung wenn der Audio-Output-Sink nicht korrekt verbunden ist oder
 * wenn Main und Cue auf verschiedene AudioContext-Instanzen (sinkId) zeigen (Taktdrift-Gefahr).
 *
 * Die Entscheidung ist eine reine Funktion (`sinkWarningType`), damit sie ohne
 * DOM getestet werden kann und die Komponente keine Hooks bedingt aufruft.
 */
import React from 'react';
import * as Tone from '../core/audio/compat/nativeAudioKit';
import { audioDeviceManager } from '../utils/audioDeviceManager';
import type { V2LiveSink } from '../core/audio/backends/V2LiveSink';

/** Minimale Sicht auf einen Sink – genau das, was die Warnung liest. */
export interface SinkWarningSink {
  getAudioContext(): AudioContext | null;
  readonly isConnected: boolean;
  getId?(): string;
  /**
   * Eigenes Ausgabegerät mit eigener Geräteuhr im selben AudioContext
   * (z. B. Kopfhörer per `setSinkId` auf einem Audio-Element): driftet gegen
   * Main, obwohl der Context identisch ist.
   */
  readonly separateDeviceClock?: boolean;
}

export type SinkWarningType = 'disconnected' | 'clockDrift' | 'contextMismatch';

export interface AudioSinkWarningProps {
  sink: V2LiveSink | SinkWarningSink;
  /** Optional: zweiter Sink für Vergleich (z.B. Cue-Output) */
  secondarySink?: V2LiveSink | SinkWarningSink;
  /** Optional: zusätzlicher Kontexttext (z. B. "Audio-Context nicht gestartet") */
  context?: string;
  /** Sichtbarkeits-Override (sonst automatisch basierend auf Sink-Status) */
  visible?: boolean;
  /** Callback beim Klicken auf Warnung */
  onRetry?: () => void;
  /** Taktdrift-/Context-Warnung zeigen (Default: true). */
  showClockDriftWarning?: boolean;
}

function sinkIdOf(sink: SinkWarningSink): string {
  return sink.getId?.() || 'unknown';
}

/**
 * Liefert den anzuzeigenden Warnungstyp oder `null`.
 *
 * - Ein Vergleich Main/Cue findet nur statt, wenn BEIDE Sinks einen Context
 *   haben. Ein noch nicht gestarteter Cue-Sink ist kein Context-Konflikt
 *   (vorher wurde dann fälschlich „AudioContext-Trennung“ gemeldet).
 * - Verschiedene Contexts mit verschiedener sinkId → `clockDrift`,
 *   sonst `contextMismatch`.
 * - Main hat Context, ist aber nicht verbunden → `disconnected`.
 */
export function sinkWarningType(
  sink: SinkWarningSink,
  secondarySink?: SinkWarningSink,
  showClockDriftWarning = true,
): SinkWarningType | null {
  const mainCtx = sink.getAudioContext();
  if (showClockDriftWarning && secondarySink) {
    const secondaryCtx = secondarySink.getAudioContext();
    if (mainCtx && secondaryCtx && mainCtx !== secondaryCtx) {
      const a = sinkIdOf(sink);
      const b = sinkIdOf(secondarySink);
      return a !== 'unknown' && b !== 'unknown' && a !== b ? 'clockDrift' : 'contextMismatch';
    }
    if (mainCtx && secondaryCtx && secondarySink.separateDeviceClock) {
      const a = sinkIdOf(sink);
      const b = sinkIdOf(secondarySink);
      if (a !== 'unknown' && b !== 'unknown' && a !== b) return 'clockDrift';
    }
  }
  if (mainCtx && !sink.isConnected) return 'disconnected';
  return null;
}

const TITLES: Record<SinkWarningType, string> = {
  clockDrift: 'Ausgabegeräte-Instabilität',
  contextMismatch: 'AudioContext-Trennung',
  disconnected: 'Audio-Ausgang nicht verbunden',
};

export const AudioSinkWarning: React.FC<AudioSinkWarningProps> = ({
  sink,
  secondarySink,
  context,
  visible: visibleProp,
  onRetry,
  showClockDriftWarning = true,
}) => {
  const warningType = sinkWarningType(sink, secondarySink, showClockDriftWarning);
  const visible = visibleProp ?? warningType !== null;
  if (!visible || warningType === null) return null;

  let message: React.ReactNode;
  if (warningType === 'clockDrift') {
    message = (
      <span>
        Main und Cue laufen auf <strong>verschiedene Audio-Ausgabegeräte</strong>.<br />
        Das kann zu <strong>Taktdriften</strong> führen! Verwende dieselbe Ausgabe für beide.<br />
        Bluetooth-Kopfhörer hinken Main hörbar nach und werden nicht ausgeglichen: zum Beatmatchen ein Kabel nehmen.
      </span>
    );
  } else if (warningType === 'contextMismatch') {
    message = (
      <span>
        Main und Cue verwenden <strong>verschiedene AudioContext-Instanzen</strong>.<br />
        Dies kann Synchronisationsprobleme verursachen.
      </span>
    );
  } else {
    message = context || (
      <span>
        Der Audio-Output-Sink konnte nicht mit der AudioContext verbunden werden.<br />
        Mögliche Ursachen: Browser-Fokus-richtlinien, Audio-Context nicht gestartet.
      </span>
    );
  }

  return (
    <div
      role="alert"
      className="fixed bottom-4 right-4 max-w-xs bg-slate-900 border-2 border-amber-500 rounded-lg p-4 shadow-xl z-50 transition-all duration-300 opacity-100 translate-y-0"
    >
      <div className="flex items-start gap-2">
        <div className="text-amber-400 text-2xl">⚠️</div>
        <div className="flex-1">
          <h3 className="font-bold text-amber-300 mb-1">{TITLES[warningType]}</h3>
          <p className="text-slate-300 text-sm">{message}</p>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="mt-2 px-3 py-1 text-xs font-medium bg-amber-600 text-slate-900 rounded hover:bg-amber-500 transition-colors"
            >
              Erneut versuchen
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

/** G7: eigenes Kopfhörergerät (Binaural/Cue) als Zweit-Sink für die Warnung. */
export function headphoneCueSink(ctx: AudioContext | null, deviceId: string): SinkWarningSink {
  return {
    getAudioContext: () => ctx,
    get isConnected() { return !!ctx && ctx.state !== 'closed'; },
    getId: () => deviceId,
    separateDeviceClock: true,
  };
}

/** Main-Sink des lokalen Monitors (App-AudioContext + gewähltes Ausgabegerät). */
function mainMonitorSink(): SinkWarningSink {
  const ctx = (Tone.context as unknown as { rawContext?: AudioContext } | undefined)?.rawContext ?? null;
  return {
    getAudioContext: () => ctx,
    get isConnected() { return !!ctx && ctx.state !== 'closed'; },
    getId: () => audioDeviceManager.currentOutput || 'default',
  };
}

/**
 * G7: Warnung im Bereich „Dein Monitor“, verdrahtet mit den echten Werten:
 * Main = App-AudioContext mit dem gewählten Ausgabegerät (`audioDeviceManager`).
 * Ist ein eigenes Kopfhörergerät aktiv (Binaural-Monitor per `setSinkId`),
 * übergibt der Aufrufer es als `cueSink`; dann erscheint die Drift-Warnung.
 */
export const MonitorSinkWarning: React.FC<{ cueSink?: SinkWarningSink }> = ({ cueSink }) => {
  return <AudioSinkWarning sink={mainMonitorSink()} secondarySink={cueSink} />;
};
