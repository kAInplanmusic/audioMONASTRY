import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import type { SamplerPad } from '../../core/sampler/samplerPads';
import { audioEngine } from '../../utils/audioEngine';

/** Wellenform eines Pads mit Ausschnitt und Schleife (nur Anzeige). */
export function SampleWave({ pad }: { pad: SamplerPad }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const synti = audioEngine.synti;
  const status = useSyncExternalStore((l) => synti.subscribe(l), () => synti.sampleStatus(pad.url));
  const peaks = status === 'ready' ? synti.peaks(pad.url) : null;
  useEffect(() => {
    const el = canvas.current, g = el?.getContext?.('2d');
    if (!el || !g) return;
    g.clearRect(0, 0, el.width, el.height);
    if (!peaks) return;
    g.fillStyle = '#9fc4ff';
    const w = el.width / peaks.length;
    peaks.forEach((p, i) => { const h = Math.max(1, p * el.height); g.fillRect(i * w, (el.height - h) / 2, Math.max(1, w - 1), h); });
  }, [peaks]);
  const pct = (v: number) => `${v * 100}%`;
  return (
    <div className="am-c-wave" role="img" aria-label={`Wellenform, Ausschnitt ${Math.round(pad.start * 100)} bis ${Math.round(pad.end * 100)} %`}>
      <canvas ref={canvas} width={480} height={54} />
      {pad.loop && <i className="am-c-loop" style={{ left: pct(pad.loopStart), right: pct(1 - pad.loopEnd) }} />}
      <i className="am-c-out" style={{ left: 0, width: pct(pad.start) }} />
      <i className="am-c-out" style={{ right: 0, width: pct(1 - pad.end) }} />
      {status !== 'ready' && <span className="am-hint" style={{ position: 'absolute', left: 6, top: 4 }}>{status === 'failed' ? 'Klang nicht ladbar' : 'lädt …'}</span>}
    </div>
  );
}
