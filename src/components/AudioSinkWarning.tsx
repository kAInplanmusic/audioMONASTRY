/**
 * audioMONASTRY · Audio Sink Warning Component
 * Warnung wenn der Audio-Output-Sink nicht korrekt verbunden ist.
 */
import React, { useEffect, useState } from 'react';
import type { V2LiveSink } from '../core/audio/backends/V2LiveSink';

export interface AudioSinkWarningProps {
  sink: V2LiveSink;
  /** Optional: zusätzlicher Kontexttext (z. B. "Audio-Context nicht gestartet") */
  context?: string;
  /** Sichtbarkeits-Override (sonst automatisch basierend auf Sink-Status) */
  visible?: boolean;
  /** Callback beim Klicken auf Warnung */
  onRetry?: () => void;
}

export const AudioSinkWarning: React.FC<AudioSinkWarningProps> = ({
  sink,
  context,
  visible: visibleProp,
  onRetry,
}) => {
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    // Warning nur anzeigen wenn:
    // 1. AudioContext existiert, aber V2-Sink nicht verbunden
    // 2. AudioCapture aktiv, aber kein Output-Sink
    const hasContext = !!sink.getAudioContext();
    const isSinkConnected = sink.isConnected;
    const showWarning = hasContext && !isSinkConnected;
    
    setIsVisible(showWarning);
  }, [sink]);

  // Wenn sichtbarkeit vom Eltern-Component gesteuert wird
  const visible = visibleProp !== undefined ? visibleProp : isVisible;
  const isWarning = visible && !sink.isConnected && !!sink.getAudioContext();

  if (!isWarning) return null;

  return (
    <div className="fixed bottom-4 right-4 max-w-xs bg-slate-900 border-2 border-amber-500 rounded-lg p-4 shadow-xl z-50">
      <div className="flex items-start gap-2">
        <div className="text-amber-400 text-2xl">⚠️</div>
        <div className="flex-1">
          <h3 className="font-bold text-amber-300 mb-1">Audio-Ausgang nicht verbunden</h3>
          <p className="text-slate-300 text-sm">
            {context || (
              <>
                Der Audio-Output-Sink konnte nicht mit der AudioContext verbunden werden.
                <br />
                Mögliche Ursachen: Browser-Fokus-richtlinien, Audio-Context nicht gestartet.
              </>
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