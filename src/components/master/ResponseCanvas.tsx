/**
 * Frequenzgang mit Live-Spektrum (masterMONK-EQ, dspMONK-Filter)
 * ==============================================================
 * Kurve kommt als fertige dB-Funktion von außen (dieselbe EQ-Mathematik wie der Ton), das Spektrum
 * vom Fan-out-Tap am hörbaren Ausgang. Punkte lassen sich greifen: Höhe = Gain, optional Breite = Frequenz.
 */
import React, { useEffect, useMemo, useRef } from 'react';
import { audioEngine } from '../../utils/audioEngine';

const W = 900, H = 150, F_MIN = 20, F_MAX = 20000, RANGE = 18, STEP = 3;
const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const xOf = (f: number) => (Math.log(f / F_MIN) / Math.log(F_MAX / F_MIN)) * W;
const fOf = (x: number) => F_MIN * Math.pow(F_MAX / F_MIN, clamp(x, 0, W) / W);
const yOf = (db: number) => H / 2 - (clamp(db, -RANGE, RANGE) / RANGE) * (H / 2);
const CURVE_FREQS = Array.from({ length: W / STEP + 1 }, (_, k) => fOf(k * STEP));
const GRID_FREQS = [30, 60, 100, 200, 500, 1000, 2000, 5000, 10000];

export interface ResponsePoint { freq: number; db: number }

export const ResponseCanvas = React.memo(function ResponseCanvas({ label, on, response, points, selected, disabled, onSelect, onDrag }: {
  label: string; on: boolean; response: (freqs: readonly number[]) => number[]; points: readonly ResponsePoint[]; selected: number;
  disabled?: boolean; onSelect: (index: number) => void; onDrag: (index: number, freq: number, db: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drag = useRef(-1);
  const curve = useMemo(() => response(CURVE_FREQS), [response]);
  const view = useRef({ curve, points, selected, on });
  useEffect(() => { view.current = { curve, points, selected, on }; }, [curve, points, selected, on]);

  useEffect(() => {
    const canvas = canvasRef.current, ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return undefined;
    const color = getComputedStyle(canvas).getPropertyValue('--c').trim() || '#2dd4bf';
    let analyser: AnalyserNode | null = null, bins: Uint8Array<ArrayBuffer> | null = null, lastTap = -Infinity, last = 0, raf = 0;
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (now - last < 33 || !canvas.offsetWidth) return;
      last = now;
      const v = view.current;
      ctx.fillStyle = '#040912'; ctx.fillRect(0, 0, W, H);
      ctx.lineWidth = 1; ctx.font = '10px monospace'; ctx.textAlign = 'center';
      for (let db = -12; db <= 12; db += 6) { ctx.strokeStyle = db === 0 ? '#1d3360' : '#0f1d3a'; ctx.beginPath(); ctx.moveTo(0, yOf(db)); ctx.lineTo(W, yOf(db)); ctx.stroke(); }
      for (const f of GRID_FREQS) {
        ctx.strokeStyle = '#0f1d3a'; ctx.beginPath(); ctx.moveTo(xOf(f), 0); ctx.lineTo(xOf(f), H); ctx.stroke();
        ctx.fillStyle = '#6c82ab'; ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, xOf(f), H - 3);
      }
      // Ohne laufenden Ton gibt es keinen Tap; alle 2 s neu versuchen.
      if (!analyser && now - lastTap > 2000) { lastTap = now; analyser = audioEngine.createVisualAnalyser(2048); if (analyser) bins = new Uint8Array(analyser.frequencyBinCount); }
      if (analyser && bins) {
        analyser.getByteFrequencyData(bins);
        const binHz = analyser.context.sampleRate / analyser.fftSize;
        ctx.beginPath(); ctx.moveTo(0, H);
        for (let x = 0; x <= W; x += STEP) ctx.lineTo(x, H - (bins[clamp(Math.round(fOf(x) / binHz), 1, bins.length - 1)] / 255) * H * 0.92);
        ctx.lineTo(W, H); ctx.closePath(); ctx.fillStyle = 'rgba(110,150,255,0.18)'; ctx.fill();
      }
      ctx.strokeStyle = v.on ? color : '#24406f'; ctx.lineWidth = 2.5; ctx.beginPath();
      v.curve.forEach((db, k) => (k === 0 ? ctx.moveTo(0, yOf(v.on ? db : 0)) : ctx.lineTo(k * STEP, yOf(v.on ? db : 0))));
      ctx.stroke();
      if (!v.on) return;
      v.points.forEach((p, i) => {
        ctx.beginPath(); ctx.arc(xOf(p.freq), yOf(p.db), i === v.selected ? 6 : 3.5, 0, Math.PI * 2);
        ctx.fillStyle = color; ctx.fill();
        if (i === v.selected) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke(); }
      });
    };
    raf = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(raf); if (analyser) audioEngine.disconnectVisualAnalyser(analyser); };
  }, []);

  const at = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const r = e.currentTarget.getBoundingClientRect(), f = fOf(((e.clientX - r.left) / r.width) * W);
    if (drag.current < 0) {
      let best = Infinity;
      points.forEach((p, i) => { const d = Math.abs(Math.log(p.freq / f)); if (d < best) { best = d; drag.current = i; } });
      if (drag.current < 0) return;
      onSelect(drag.current);
    }
    if (!disabled && on) onDrag(drag.current, f, Math.round(clamp((0.5 - (e.clientY - r.top) / r.height) * 2 * RANGE, -12, 12) * 10) / 10);
  };
  return (
    <canvas ref={canvasRef} width={W} height={H} className="am-cv am-eqcv" aria-label={label}
      onPointerDown={(e) => { e.preventDefault(); e.currentTarget.setPointerCapture?.(e.pointerId); drag.current = -1; at(e); }}
      onPointerMove={(e) => { if (drag.current >= 0) at(e); }}
      onPointerUp={() => { drag.current = -1; }} onPointerCancel={() => { drag.current = -1; }} />
  );
});
