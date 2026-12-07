/**
 * audioMONASTRY · MIDI-Learn Component
 * Ermöglicht das Lernen von MIDI-Controller-Kontrolln für Deck-Operationen.
 */
import React, { useEffect, useState, useRef } from 'react';
import type { ControlMessage } from '../core/interfaces';
import type { ParsedMidiEvent } from '../core/hardware/midiCodec';

export interface MidiLearnAssignment {
  id: string; // z. B. "deckL.rate", "deckR.cue"
  label: string; // Benutzerfreundlicher Name
  description?: string;
  currentValue?: number;
}

export interface MidiLearnProps {
  assignments: MidiLearnAssignment[];
  onLearn: (id: string, msg: ControlMessage) => void;
  onCancel?: () => void;
  /** Dauer in ms für Learn-Mode (default: 30s) */
  timeoutMs?: number;
}

export const MidiLearn: React.FC<MidiLearnProps> = ({
  assignments,
  onLearn,
  onCancel,
  timeoutMs = 30_000,
}) => {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [countdown, setCountdown] = useState(0);
  const countdownRef = useRef<number | null>(null);
  const timeoutRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      if (countdownRef.current) clearInterval(countdownRef.current);
    };
  }, []);

  const startLearn = (id: string) => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    setActiveId(id);
    setCountdown(Math.ceil(timeoutMs / 1000));

    // Countdown
    countdownRef.current = window.setInterval(() => {
      setCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(countdownRef.current!);
          setActiveId(null);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    // Timeout
    timeoutRef.current = window.setTimeout(() => {
      if (countdownRef.current) clearInterval(countdownRef.current);
      setActiveId(null);
    }, timeoutMs);
  };

  const cancelLearn = () => {
    if (countdownRef.current) clearInterval(countdownRef.current);
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    setActiveId(null);
    onCancel?.();
  };

  // Konvertiert ein MIDI-Event zu einem ControlMessage
  const midiToControl = (ev: ParsedMidiEvent): ControlMessage => {
    switch (ev.type) {
      case 'cc':
        return { kind: 'cc', idNum: ev.controller, value: ev.value, channel: ev.channel };
      case 'noteOn':
        return { kind: 'noteOn', idNum: ev.note, value: ev.velocity, channel: ev.channel };
      case 'noteOff':
        return { kind: 'noteOff', idNum: ev.note, value: 0, channel: ev.channel };
      case 'program':
        return { kind: 'program', idNum: ev.program, value: ev.program, channel: ev.channel };
      case 'pitchBend':
        return { kind: 'pitch', idNum: 0, value: ev.value, channel: ev.channel };
      default:
        return { kind: 'cc', idNum: 0, value: 0, channel: 1 };
    }
  };

  // Simuliert MIDI-Event-Empfang (in echter App vom MIDI-Input)
  const handleMidiEvent = (ev: ParsedMidiEvent) => {
    if (activeId) {
      onLearn(activeId, midiToControl(ev));
      cancelLearn();
    }
  };

  return (
    <div className="bg-slate-800 rounded-lg p-4 max-w-md">
      <div className="flex justify-between items-center mb-3">
        <h3 className="font-bold text-slate-100">MIDI-Learn</h3>
        {activeId && (
          <span className="text-amber-400 text-sm">
            ⏱ {countdown}s
          </span>
        )}
      </div>

      <div className="space-y-2 max-h-64 overflow-y-auto">
        {assignments.map((a) => (
          <div
            key={a.id}
            className={`p-3 rounded border transition-all ${
              activeId === a.id
                ? 'border-amber-400 bg-slate-900'
                : 'border-slate-700 hover:border-slate-600'
            }`}
          >
            <div className="flex justify-between items-center">
              <div>
                <div className="font-medium text-slate-100">{a.label}</div>
                {a.description && (
                  <div className="text-xs text-slate-400">{a.description}</div>
                )}
              </div>
              <button
                onClick={() => startLearn(a.id)}
                className={`px-3 py-1 text-xs font-medium rounded transition-colors ${
                  activeId === a.id
                    ? 'bg-amber-500 text-slate-900 cursor-default'
                    : 'bg-amber-600 text-slate-100 hover:bg-amber-500'
                }`}
                disabled={!!activeId}
              >
                {activeId === a.id ? 'Lernen...' : '📵'}
              </button>
            </div>
          </div>
        ))}
      </div>

      {activeId && (
        <div className="mt-4 p-3 bg-amber-900/20 border border-amber-500 rounded">
          <p className="text-amber-300 text-sm text-center">
            Drücke nun die gewünschte MIDI-Taste/Knopf für <strong>{assignments.find(a => a.id === activeId)?.label}</strong>
          </p>
        </div>
      )}

      {onCancel && (
        <button
          onClick={cancelLearn}
          className="mt-3 w-full py-2 text-sm text-slate-300 bg-slate-700 rounded hover:bg-slate-600 transition-colors"
        >
          Abbrechen
        </button>
      )}
    </div>
  );
};