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
  /** Optional: Clock-Drift Warnung (wenn true und sinkId unterschiedlich sind) */
  showClockDriftWarning?: boolean;
}

// Hilfsfunktion: erzeugt einen eindeutigen Hash für AudioContext-Instanz
function getContextId(ctx: AudioContext | null): string {
  if (!ctx) return '';
  // Verwende die context-Adresse als eindeutigen Identifier
  // (AudioContext-Instanzen sind in der gleichen Session eindeutig)
  return String(ctx);
}

/** 
 * Prüft ob zwei Sinks dieselbe AudioContext teilen.
 * Unterschiedliche Context-IDs deuten auf Taktdrift-Gefahr hin.
 */
function sinksShareContext(main: V2LiveSink, secondary: V2LiveSink): boolean {
  const mainCtx = main.getAudioContext();
  const secondaryCtx = secondary.getAudioContext();
  if (!mainCtx || !secondaryCtx) return false;
  return mainCtx === secondaryCtx;
}

/** 
 * Extrahiert die sinkId aus einem V2LiveSink für Debug-Zwecke.
 * V2LiveSink hat eine getId() Methode für eindeutige Identifikation.
 */
function getSinkId(sink: V2LiveSink): string {
  return sink.getId?.() || 'unknown';
}

export const AudioSinkWarning: React.FC<AudioSinkWarningProps> = ({
  sink,
  secondarySink,
  context,
  visible: visibleProp,
  onRetry,
  showClockDriftWarning = true,
}) => {
  const [isVisible, setIsVisible] = useState(false);
  const [warningType, setWarningType] = useState<'disconnected' | 'clockDrift' | 'contextMismatch'>('disconnected');
  
  // Use ref to track previous warning state for animation
  const prevWarningRef = useRef<string | null>(null);
  
  // Prüfe ob Main und Cue auf verschiedene AudioContext-Instanzen zeigen
  const sinkIdMismatch = useMemo(() => {
    if (!secondarySink) return false;
    return !sinksShareContext(sink, secondarySink);
  }, [sink, secondarySink]);

  // Prüfe ob sinkIds unterschiedlich sind (hardware-level drift warning)
  const sinkIdDifferent = useMemo(() => {
    if (!secondarySink) return false;
    const mainSinkId = getSinkId(sink);
    const secondarySinkId = getSinkId(secondarySink);
    return mainSinkId !== secondarySinkId && mainSinkId !== 'unknown' && secondarySinkId !== 'unknown';
  }, [sink, secondarySink]);

  useEffect(() => {
    // Warning nur anzeigen wenn:
    // 1. AudioContext existiert, aber V2-Sink nicht verbunden
    // 2. AudioCapture aktiv, aber kein Output-Sink
    // 3. Main und Cue auf verschiedene AudioContext-Instanzen (Taktdrift-Gefahr)
    const hasContext = !!sink.getAudioContext();
    const isSinkConnected = sink.isConnected;
    
    let showWarning = false;
    let warningType = 'disconnected' as 'disconnected' | 'clockDrift' | 'contextMismatch';
    
    if (sinkIdMismatch) {
      showWarning = true;
      warningType = sinkIdDifferent ? 'clockDrift' : 'contextMismatch';
    } else if (hasContext && !isSinkConnected) {
      showWarning = true;
    }
    
    setIsVisible(showWarning);
    setWarningType(warningType);
    prevWarningRef.current = showWarning ? warningType : null;
  }, [sink, sinkIdMismatch, sinkIdDifferent]);

  // Wenn sichtbarkeits-Override vom Eltern-Component gesteuert wird
  const visible = visibleProp !== undefined ? visibleProp : isVisible;
  const isWarning = visible && (!sink.isConnected && !!sink.getAudioContext() || sinkIdMismatch);

  if (!isWarning) return null;

  // Warning-Text basierend auf Typ
  const getWarningTitle = () => {
    switch (warningType) {
      case 'clockDrift':
        return 'Ausgabegeräte-Instabilität';
      case 'contextMismatch':
        return 'AudioContext-Trennung';
      default:
        return 'Audio-Ausgang nicht verbunden';
    }
  };

  const getWarningMessage = () => {
    switch (warningType) {
      case 'clockDrift':
        return (
          <span>
            Main und Cue laufen auf <strong>verschiedene Audio-Ausgabegeräte</strong>.<br />
            Das kann zu <strong>Taktdriften</strong> führen! Verwende dieselbe Ausgabe für beide.
          </span>
        );
      case 'contextMismatch':
        return (
          <span>
            Main und Cue verwenden <strong>verschiedene AudioContext-Instanzen</strong>.<br />
            Dies kann Synchronisationsprobleme verursachen.
          </span>
        );
      default:
        return context || (
          <span>
            Der Audio-Output-Sink konnte nicht mit der AudioContext verbunden werden.<br />
            Mögliche Ursachen: Browser-Fokus-richtlinien, Audio-Context nicht gestartet.
          </span>
        );
    }
  };

  // Animierte Einblendung
  const [animateIn, setAnimateIn] = useState(false);
  useEffect(() => {
    if (visible) {
      setAnimateIn(true);
    }
  }, [visible]);

  return (
    <div 
      className={`fixed bottom-4 right-4 max-w-xs bg-slate-900 border-2 border-amber-500 rounded-lg p-4 shadow-xl z-50 transition-all duration-300 ${
        animateIn ? 'opacity-100 translate-y-0' : 'opacity-0 translate-y-4'
      }`}
    >
      <div className="flex items-start gap-2">
        <div className="text-amber-400 text-2xl">⚠️</div>
        <div className="flex-1">
          <h3 className="font-bold text-amber-300 mb-1">
            {getWarningTitle()}
          </h3>
          <p className="text-slate-300 text-sm">
            {getWarningMessage()}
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