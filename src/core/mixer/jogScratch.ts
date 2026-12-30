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
const JOG_TOP_RADIUS = 0.78;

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

/** Teller berührt, aber so lange unbewegt: gilt als angehalten (ms). */
const JOG_STILL_MS = 60;
/** Fehlt Drehung, holt die Stimme sie in dieser Zeit (s) auf; mehr als der Höchstwert (s Titel) verfällt. */
const CATCH_UP_S = 0.1;
const MAX_OWED_S = 0.5;
/** Grenzen der Stimme: rückwärts kann sie nicht. */
const played = (rate: number): number => Math.max(0.25, Math.min(4, rate));

/**
 * Der Titel folgt der gedrehten Strecke, nicht nur der letzten Geschwindigkeit. Kommen die Meldungen der
 * Maus auf einem ausgelasteten Rechner spät, hat die Stimme inzwischen zu wenig gespielt; der Rest wird aufgeholt.
 */
export class JogTurn {
  private owed = 0;
  private rate: number;
  private since: number;
  private gap = 0;
  private held = false;
  constructor(private angle: number, private at: number, rate: number, now: number) { this.rate = played(rate); this.since = now; }
  /** Drehung bis `angle` (rad) zum Zeitpunkt `at` (ms, Zeit der Bewegung), verarbeitet um `now` (ms) → neue Rate. */
  move(angle: number, at: number, now: number): number | null {
    const turned = angleDelta(this.angle, angle), rate = jogScratchRate(turned, (at - this.at) / 1000);
    if (rate === null) return null;
    this.settle(now);
    const owed = this.owed + turned / (2 * Math.PI * JOG_REV_PER_SEC);
    // Vorsprung aus dem Aufholen zählt gegen; was beim Halten oder Rückwärtsdrehen weiterlief, nicht.
    this.owed = Math.max(this.held || turned < 0 ? 0 : -MAX_OWED_S, Math.min(MAX_OWED_S, owed));
    this.held = false;
    this.gap = at - this.at; this.angle = angle; this.at = at;
    return this.apply(rate + this.owed / Math.max(CATCH_UP_S, this.gap / 1000));
  }
  /** Keine Bewegung mehr gemeldet: Teller steht. */
  hold(now: number): number { this.settle(now); this.held = true; return this.apply(0); }
  /** Wartezeit bis `hold` (ms): bei langsam eintreffenden Meldungen länger, sonst bremst jede Lücke. */
  stillAfter(): number { return Math.min(250, Math.max(JOG_STILL_MS, 2 * this.gap)); }
  private settle(now: number): void { this.owed -= (this.rate * Math.max(0, now - this.since)) / 1000; this.since = now; }
  private apply(rate: number): number { this.rate = played(rate); return this.rate; }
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
