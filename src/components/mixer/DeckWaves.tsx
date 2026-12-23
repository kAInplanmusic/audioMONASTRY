/** Wellenformen eines Decks: laufender Ausschnitt mit Beat-Raster und Gesamtübersicht zum Springen. */
import React, { useEffect, useRef } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { WAVE_RATE, beatsBetween, deckWave, type DeckWave } from '../../core/mixer/deckWaveform';
import type { SessionLoop } from '../../core/mixer/deckLoops';

type Side = 'L' | 'R';
export const DECK_COLOR: Record<Side, string> = { L: '#4cc9f0', R: '#ff9f43' };
const CUE_COLOR = ['#b26bff', '#e879f9', '#4ade80', '#3b82f6', '#facc15', '#22d3ee', '#f87171', '#f59e0b'];

interface WaveProps { side: Side; cues: number[]; loop: SessionLoop | null; clock?: { bpm: number; firstBeatSec: number } | null; height?: number }

function prepare(cv: HTMLCanvasElement): { g: CanvasRenderingContext2D; w: number; h: number; dpr: number } | null {
  const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
  if (w < 8 || h < 4) return null;
  if (cv.width !== w) cv.width = w;
  if (cv.height !== h) cv.height = h;
  const g = cv.getContext('2d');
  if (!g) return null;
  g.globalAlpha = 1;
  g.fillStyle = '#04070d'; g.fillRect(0, 0, w, h);
  return { g, w, h, dpr };
}
/** Drei Bänder übereinander: Bass in Deckfarbe, Mitten heller, Höhen weiß. */
function drawBars(g: CanvasRenderingContext2D, wave: DeckWave, color: string, w: number, h: number, bar: number, range: (x: number) => [number, number]): void {
  const n = Math.ceil(w / bar);
  const peaks = [new Float32Array(n), new Float32Array(n), new Float32Array(n)];
  const bands = [wave.low, wave.mid, wave.high];
  for (let i = 0; i < n; i += 1) {
    const [a, b] = range(i * bar);
    for (let c = Math.max(0, a); c < Math.min(wave.done, Math.max(a + 1, b)); c += 1) for (let k = 0; k < 3; k += 1) if (bands[k][c] > peaks[k][i]) peaks[k][i] = bands[k][c];
  }
  ([[color, 0.95, 1], ['#dbe7ff', 0.55, 0.8], ['#ffffff', 0.9, 0.55]] as const).forEach(([fill, alpha, scale], k) => {
    g.fillStyle = fill; g.globalAlpha = alpha;
    for (let i = 0; i < n; i += 1) {
      const bh = (peaks[k][i] / 255) * h * scale;
      if (bh >= 1) g.fillRect(i * bar, (h - bh) / 2, Math.max(1, bar - 1), bh);
    }
  });
  g.globalAlpha = 1;
}
/** Zeichnet je Bild, solange das Deck läuft; sonst nur viermal je Sekunde. */
function useDraw(ref: React.RefObject<HTMLCanvasElement | null>, side: Side, draw: (cv: HTMLCanvasElement) => void, idleOnly = false): void {
  const fn = useRef(draw);
  useEffect(() => { fn.current = draw; });
  useEffect(() => {
    let raf = 0, last = -Infinity;
    const loop = (t: number) => {
      raf = requestAnimationFrame(loop);
      const running = !idleOnly && audioEngine.getDeckPlayer(side).getState().playing;
      if (!ref.current || (!running && t - last < 200)) return;
      last = t; fn.current(ref.current);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [ref, side, idleOnly]);
}

/** Laufende Wellenform: Abspielkopf in der Mitte, 4 s davor und danach. In Pause lässt sie sich ziehen. */
export function DeckWaveScroll({ side, cues, loop, clock, height = 54, disabled = false }: WaveProps & { disabled?: boolean }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const drag = useRef<{ x: number; at: number } | null>(null);
  const SPAN = 4;
  useDraw(ref, side, (cv) => {
    const p = prepare(cv);
    if (!p) return;
    const { g, w, h, dpr } = p, player = audioEngine.getDeckPlayer(side), st = player.getState();
    if (st.buffer && player.hasVoice()) {
      const pos = player.getPosition(), span = SPAN * Math.max(0.25, st.rate);
      const x = (sec: number) => ((sec - pos) / span + 1) * (w / 2);
      const col = (px: number) => Math.floor((pos + (px / (w / 2) - 1) * span) * WAVE_RATE);
      if (loop && loop.end > loop.start) {
        g.fillStyle = loop.on ? 'rgba(61,220,132,.28)' : 'rgba(61,220,132,.1)';
        g.fillRect(x(loop.start), 0, x(loop.end) - x(loop.start), h);
      }
      drawBars(g, deckWave(st.buffer), DECK_COLOR[side], w, h, 2 * dpr, (px) => [col(px), col(px + 2 * dpr)]);
      if (clock) for (const b of beatsBetween(clock.bpm, clock.firstBeatSec, Math.max(0, pos - span), Math.min(st.duration, pos + span))) {
        g.fillStyle = b.bar ? 'rgba(255,90,90,.95)' : 'rgba(255,255,255,.42)';
        g.fillRect(x(b.at), 0, dpr, b.bar ? h : h * 0.16);
        if (!b.bar) g.fillRect(x(b.at), h * 0.84, dpr, h * 0.16);
      }
      cues.forEach((c, i) => { if (c >= 0 && Math.abs(c - pos) < span) { g.fillStyle = CUE_COLOR[i % 8]; g.fillRect(x(c) - dpr, 0, 2 * dpr, h); g.fillRect(x(c), 0, 9 * dpr, 8 * dpr); } });
    }
    g.fillStyle = '#fff'; g.fillRect(w / 2 - dpr, 0, 2 * dpr, h);
  });
  const end = () => { drag.current = null; };
  return (
    <canvas ref={ref} className="am-wave" style={{ height, touchAction: 'none' }} data-testid={`deck-wave-${side}`}
      role="img" aria-label={`Wellenform Deck ${side === 'L' ? 1 : 2}`} title="Wellenform mit Beat-Raster; in Pause ziehen, um die Stelle zu suchen"
      onPointerDown={(e) => {
        const player = audioEngine.getDeckPlayer(side);
        if (disabled || !player.hasVoice() || player.getState().playing) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { x: e.clientX, at: player.getPosition() };
      }}
      onPointerMove={(e) => {
        if (!drag.current || audioEngine.getDeckPlayer(side).getState().playing) return;
        audioEngine.deckSeek(side, drag.current.at - ((e.clientX - drag.current.x) / (e.currentTarget.getBoundingClientRect().width / 2)) * SPAN);
      }}
      onPointerUp={end} onPointerCancel={end} />
  );
}

/** Ganzer Titel auf einen Blick; Tippen springt an die Stelle. */
export function DeckWaveOverview({ side, cues, loop, height = 26, disabled = false }: WaveProps & { disabled?: boolean }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useDraw(ref, side, (cv) => {
    const p = prepare(cv);
    if (!p) return;
    const { g, w, h, dpr } = p, player = audioEngine.getDeckPlayer(side), st = player.getState();
    if (!st.buffer || !player.hasVoice() || !(st.duration > 0)) return;
    const wave = deckWave(st.buffer), per = wave.columns / w, x = (sec: number) => (sec / st.duration) * w, now = x(player.getPosition());
    drawBars(g, wave, DECK_COLOR[side], w, h, dpr, (px) => [Math.floor(px * per), Math.floor((px + dpr) * per)]);
    g.fillStyle = 'rgba(4,7,13,.6)'; g.fillRect(0, 0, now, h);
    if (loop && loop.end > loop.start) { g.fillStyle = 'rgba(61,220,132,.35)'; g.fillRect(x(loop.start), 0, Math.max(2 * dpr, x(loop.end) - x(loop.start)), h); }
    cues.forEach((c, i) => { if (c >= 0) { g.fillStyle = CUE_COLOR[i % 8]; g.fillRect(x(c), 0, 2 * dpr, h); } });
    g.fillStyle = '#fff'; g.fillRect(now - dpr, 0, 2 * dpr, h);
  }, true);
  const seek = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const player = audioEngine.getDeckPlayer(side), r = e.currentTarget.getBoundingClientRect();
    if (disabled || !player.hasVoice() || r.width < 1) return;
    audioEngine.deckSeek(side, Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * player.getState().duration);
  };
  return <canvas ref={ref} className="am-wave am-wave-all" style={{ height }} data-testid={`deck-overview-${side}`} role="img"
    aria-label={`Titelübersicht Deck ${side === 'L' ? 1 : 2}`} title="Ganzer Titel: tippen springt an die Stelle" onPointerDown={seek} />;
}
