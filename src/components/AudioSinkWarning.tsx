/** audioMONASTRY · Audio Sink Warning Component
 * Warnung wenn der Audio-Output-Sink nicht korrekt verbunden ist oder
 * wenn Main und Cue auf verschiedene AudioContext-Instanzen (sinkId) zeigen (Taktdrift-Gefahr).
 */
import React, { useEffect, useState, useMemo, useRef } from 'react';
import type { V2LiveSink } from '../core/audio/backends/V2LiveSink';

export interface AudioSinkWarningProps {
  sink: V2LiveSink;
  /** Optional: zweiter Sink für Vergleich (z.B. Cue-Output) */
  secondarySink?: V2LiveSink;
  /** Optional: zusätzlicher Kontexttext (z. B. "Audio-Context nicht gestartet") */
  context?: string;
  /** Sichtbarkeits-Override (sonst automatisch basierend auf Sink-Status) */
  visible?: boolean;
  /** Callback beim Klicken auf Warnung */
  onRetry?: () => void;
}

// Hilfsfunktion: erzeugt einen eindeutigen Hash für AudioContext-Instanz
function getContextId(ctx: AudioContext | null): string {
  if (!ctx) return '';
  // Verwende die context-Adresse als eindeutigen Identifier
  // (AudioContext-Instanzen sind in der gleichen Session eindeutig)
  return String(ctx);
}

export const AudioSinkWarning: React.FC<AudioSinkWarningProps> = ({
  sink,
  secondarySink,
  context,
  visible: visibleProp,
  onRetry,
}) => {
  const [isVisible, setIsVisible] = useState(false);

  // Prüfe ob Main und Cue auf verschiedene AudioContext-Instanzen zeigen
  const sinkIdMismatch = useMemo(() => {
    if (!secondarySink) return false;
    const mainCtx = sink.getAudioContext();
    const cueCtx = secondarySink.getAudioContext();
    if (!mainCtx || !cueCtx) return false;
    // Vergleiche die AudioContext-Instanzen
    return mainCtx !== cueCtx;
  }, [sink, secondarySink]);

  useEffect(() => {
    // Warning nur anzeigen wenn:
    // 1. AudioContext existiert, aber V2-Sink nicht verbunden
    // 2. AudioCapture aktiv, aber kein Output-Sink
    // 3. Main und Cue auf verschiedene AudioContext-Instanzen (Taktdrift-Gefahr)
    const hasContext = !!sink.getAudioContext();
    const isSinkConnected = sink.isConnected;
    const showWarning = (hasContext && !isSinkConnected) || sinkIdMismatch;
    
    setIsVisible(showWarning);
  }, [sink, sinkIdMismatch]);

  // Wenn sichtbarkeits-Override vom Eltern-Component gesteuert wird
  const visible = visibleProp !== undefined ? visibleProp : isVisible;
  const isWarning = visible && (!sink.isConnected && !!sink.getAudioContext() || sinkIdMismatch);

  if (!isWarning) return null;

  return (
    <div className="fixed bottom-4 right-4 max-w-xs bg-slate-900 border-2 border-amber-500 rounded-lg p-4 shadow-xl z-50">
      <div className="flex items-start gap-2">
        <div className="text-amber-400 text-2xl">⚠️</div>
        <div className="flex-1">
          <h3 className="font-bold text-amber-300 mb-1">
            {sinkIdMismatch ? 'Ausgabegeräte-Instabilität' : 'Audio-Ausgang nicht verbunden'}
          </h3>
          <p className="text-slate-300 text-sm">
            {sinkIdMismatch ? (
              <>
                Main und Cue laufen auf <strong>verschiedene Audio-Ausgabegeräte</strong>.<br />
                Das kann zu <strong>Taktdriften</strong> führen! Verwende dieselbe Ausgabe für beide.
              </>
            ) : (
              context || (
                <>
                  Der Audio-Output-Sink konnte nicht mit der AudioContext verbunden werden.<br />
                  Mögliche Ursachen: Browser-Fokus-richtlinien, Audio-Context nicht gestartet.
                </>
              )
            )}
          </p>
          {onRetry && (
            <button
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