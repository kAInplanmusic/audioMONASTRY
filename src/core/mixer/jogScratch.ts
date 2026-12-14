/**
 * E4/G3: Jog-Scratch-Logik (rein, ohne DOM/Audio).
 *
 * Die Tellerbewegung wird als Winkelgeschwindigkeit gelesen und auf die
 * Deck-Rate abgebildet: eine Umdrehung in der Nenngeschwindigkeit
 * (33⅓ U/min) entspricht Rate 1. Die Stimme spielt nur vorwärts, daher
 * klemmt der DeckPlayer auf 0,25–4.
 */

/** Nenngeschwindigkeit des Tellers in Umdrehungen pro Sekunde. */
export const JOG_REV_PER_SEC = 100 / 3 / 60;

/** Anteil des Radius, innerhalb dessen der Teller „oben" berührt wird. */
export const JOG_TOP_RADIUS = 0.78;

/** Winkel (rad) eines Punktes relativ zur Tellermitte. */
export function jogAngle(x: number, y: number, cx: number, cy: number): number {
  return Math.atan2(y - cy, x - cx);
}

/** Kleinste Winkeldifferenz b − a in (−π, π]. */
export function angleDelta(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d <= -Math.PI) d += 2 * Math.PI;
  return d;
}

/** Rate aus Winkeländerung `dAngle` (rad) über `dtSec`; null bei ungültigem Zeitschritt. */
export function jogScratchRate(dAngle: number, dtSec: number): number | null {
  if (!Number.isFinite(dAngle) || !Number.isFinite(dtSec) || dtSec <= 0) return null;
  return dAngle / dtSec / (2 * Math.PI * JOG_REV_PER_SEC);
}

/** Liegt der Berührpunkt auf der Telleroberseite (innen) statt am Außenring? */
export function isJogTop(x: number, y: number, cx: number, cy: number, radius: number): boolean {
  if (!(radius > 0)) return false;
  return Math.hypot(x - cx, y - cy) <= radius * JOG_TOP_RADIUS;
}

/** MIDI-Jog (0..1, Mitte 0,5): mit Berührung Scratch-Rate 0..2, sonst Nudge ±4 %. */
export function midiJog(v: number, touching: boolean): { scratchRate: number } | { nudge: number } {
  const c = Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0.5));
  return touching ? { scratchRate: c * 2 } : { nudge: (c - 0.5) * 0.08 };
}
