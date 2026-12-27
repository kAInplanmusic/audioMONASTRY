/**
 * recordMONK · Take-Lane mit Wellenform (TODO J2)
 * ================================================
 * Eine Zeile je Take: Wellenform über den Taktbereich der Lane, darüber ein
 * Feld je Takt (Breite aus den echten Taktgrenzen inkl. Tempo-Map). Ein Klick
 * wählt den Take für diesen Takt im Comp, ein zweiter Klick setzt den Takt auf
 * Stille. Reine Anzeige; Auswahl und Halter-Prüfung liegen im Terminal.
 */
import React, { useEffect, useMemo, useState } from 'react';
import type { LaneTake, TakeLane } from '../../core/capture/takeLanes';

export interface TakeWave {
  /** Spitzenwerte 0..255 über die ganze Take-Länge. */
  peaks: readonly number[];
  seconds: number;
}

/** SVG-Fläche der Spitzenwerte (gespiegelt um die Mitte, x in 0..peaks.length, y in 0..2). */
function wavePath(peaks: readonly number[]): string {
  if (peaks.length === 0) return '';
  const y = peaks.map((p) => Math.max(0.02, p / 255));
  const top = y.map((v, i) => `${i},${(1 - v).toFixed(3)}`);
  const bottom = y.map((v, i) => `${i},${(1 + v).toFixed(3)}`).reverse();
  return `M${top.concat(bottom).join('L')}Z`;
}

interface RowProps {
  take: LaneTake;
  index: number;
  lane: TakeLane;
  /** Taktgrenzen in Sekunden ab `inBar` (Länge = Takte + 1). */
  bounds: readonly number[];
  /** Adresse des PCM; ohne Adresse ist der Take (noch) nicht in der Bibliothek. */
  url: string | undefined;
  loadWave: (take: LaneTake, url: string) => Promise<TakeWave | null>;
  disabled: boolean;
  onPick: (barIndex: number, takeId: string | null) => void;
}

const TakeRow: React.FC<RowProps> = ({ take, index, lane, bounds, url, loadWave, disabled, onPick }) => {
  const [wave, setWave] = useState<TakeWave | null>(null);
  useEffect(() => {
    let live = true;
    if (url) void loadWave(take, url).then((w) => { if (live && w) setWave(w); });
    return () => { live = false; };
  }, [take, url, loadWave]);
  const path = useMemo(() => (wave ? wavePath(wave.peaks) : ''), [wave]);
  const total = bounds[bounds.length - 1] || 1;
  return (
    <div className="am-lanerow">
      <span className="am-lbl">{index + 1}</span>
      <div className="am-lanewv">
        {wave && path && (
          <svg viewBox={`0 0 ${Math.max(1, wave.peaks.length - 1)} 2`} preserveAspectRatio="none" aria-hidden="true"
            style={{ width: `${(wave.seconds / total) * 100}%` }}>
            <path d={path} />
          </svg>
        )}
        {lane.comp.map((sel, i) => {
          const on = sel === take.id;
          return (
            <button key={i} type="button" className={on ? 'am-on' : ''} aria-pressed={on} disabled={disabled}
              style={{ left: `${(bounds[i] / total) * 100}%`, width: `${((bounds[i + 1] - bounds[i]) / total) * 100}%` }}
              onClick={() => onPick(i, on ? null : take.id)}
              aria-label={`Take ${index + 1} für Takt ${lane.inBar + i}`}
              title={on ? `Takt ${lane.inBar + i}: Take ${index + 1} aktiv – Klick setzt Stille` : `Takt ${lane.inBar + i}: Take ${index + 1} wählen`} />
          );
        })}
      </div>
    </div>
  );
};

export const TakeLaneRows: React.FC<Omit<RowProps, 'take' | 'index' | 'url'> & { urlOf: (take: LaneTake) => string | undefined }> = ({ urlOf, ...row }) => (
  <div className="am-lanerows">
    {row.lane.takes.map((take, index) => <TakeRow key={take.id} {...row} take={take} index={index} url={urlOf(take)} />)}
  </div>
);
