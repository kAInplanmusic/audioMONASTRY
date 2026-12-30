/**
 * Gemeinsame Zeitachse aller Quellen eines Geräts am Main.
 *
 * Jede Quelle hat eine eigene Verbindung. Setzte jede ihren Start selbst („jetzt + 1 s“), lägen zwei
 * Titel oder ein Drop-Pad um die Dauer des Verbindungsaufbaus versetzt im Main, obwohl der DJ sie
 * im Takt hört. Die erste Quelle legt deshalb fest, welche Stelle der Geräteuhr welchem Main-Frame
 * entspricht; jede weitere übernimmt genau das, solange mindestens eine verbunden ist.
 */
interface Anchor { key: string; source: number; frame: number; users: number }
export interface MainTimelineStart {
  /** Session, Quell- und Main-Rate: nur Gleiches teilt eine Achse. */
  session: string;
  sourceRate: number;
  rate: number;
  /** Stelle des ersten Samples auf der Geräteuhr (Frames der Quellrate). */
  sourceFrame: number;
  /** Stand des Servers beim Verbinden. */
  readyFrame: number;
}
/** So weit muss das erste Paket mindestens vor dem Server liegen, sonst käme es zu spät (Anteil einer Sekunde). */
const MIN_LEAD = 0.2;
const MAX_LEAD = 2;

export class BackendMainTimeline {
  private anchor: Anchor | null = null;
  /** Main-Frame für das erste Sample einer Quelle; `leave` gibt die Achse frei. */
  join(start: MainTimelineStart): { frame: number; leave: () => void } {
    const { rate, sourceRate, sourceFrame, readyFrame } = start, key = `${start.session}|${sourceRate}|${rate}`;
    let anchor = this.anchor;
    let frame = anchor && anchor.users > 0 && anchor.key === key ? anchor.frame + Math.round((sourceFrame - anchor.source) * rate / sourceRate) : NaN;
    if (!anchor || !(frame >= readyFrame + rate * MIN_LEAD && frame < readyFrame + rate * MAX_LEAD)) {
      frame = readyFrame + rate;
      this.anchor = anchor = { key, source: sourceFrame, frame, users: 0 };
    }
    const mine = anchor;
    mine.users++;
    let left = false;
    return { frame, leave: () => { if (!left) { left = true; mine.users--; } } };
  }
}
/** Eine Achse je Seite: alle Quellen kommen aus demselben Audio-Kontext. */
export const backendMainTimeline = new BackendMainTimeline();
