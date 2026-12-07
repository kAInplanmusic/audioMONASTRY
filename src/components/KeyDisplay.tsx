import React from 'react';
import { pitchToCamelot } from '../utils/audioAnalyzer';

export interface KeyDisplayProps {
  keyName?: string; // z. B. "A-Moll", "C-Dur"
  rate?: number;    // Playback rate, e.g. 1.05 (+5%)
  keyLock?: boolean;
}

export const KeyDisplay: React.FC<KeyDisplayProps> = ({ keyName = 'C-Dur', rate = 1.0, keyLock = false }) => {
  const camelot = pitchToCamelot(keyName);
  
  // Calculate shifted pitch in semitones if keyLock is off
  const semitones = keyLock ? 0 : 12 * Math.log2(rate);
  const semitoneDisplay = semitones > 0 ? `+${semitones.toFixed(1)}st` : `${semitones.toFixed(1)}st`;

  return (
    <div className="flex items-center gap-2 bg-slate-900 text-slate-100 px-3 py-1.5 rounded border border-slate-700 text-xs font-mono">
      <div className="font-bold text-amber-400">{camelot || '8B'}</div>
      <div className="text-slate-300">{keyName}</div>
      {!keyLock && Math.abs(rate - 1.0) > 0.005 && (
        <span className="text-amber-500 font-semibold">{semitoneDisplay}</span>
      )}
      {keyLock && (
        <span className="text-emerald-400 text-[10px] uppercase font-bold tracking-wider px-1 bg-emerald-950 rounded border border-emerald-800">
          LOCK
        </span>
      )}
    </div>
  );
};
