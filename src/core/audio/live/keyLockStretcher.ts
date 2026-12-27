/**
 * F2 Key Lock (Master Tempo): WSOLA-Time-Stretch für die DJ-Deck-Stimme im V2-Sink.
 *
 * Seit 2026-12-16 nur noch RÜCKFALL: primär dehnt Rubber Band R3 per WASM
 * (`rubberBandKeyLock.ts`); WSOLA greift, solange das WASM nicht geladen ist.
 *
 * Arbeitet direkt auf dem geladenen Quellpuffer (kein Eingangs-Ringpuffer):
 * Zwei Hann-Körner (Fenster N, Hop N/2) lesen die Quelle mit der reinen
 * Abtastratenumsetzung `pitchAdvance` = sourceRate/ctxRate, also ohne
 * Tonhöhenänderung. Das Tempo entsteht nur dadurch, dass jedes neue Korn an
 * der Zeitachse des Decks (`timeline`, läuft mit rate × pitchAdvance) beginnt.
 * Den Phasensprung zwischen den Körnern hält WSOLA klein: der Kornanfang wird
 * im Bereich ±SEARCH so verschoben, dass er am besten an die natürliche
 * Fortsetzung des vorherigen Korns anschließt (Kreuzkorrelation, ausgedünnt).
 *
 * Latenz (AGENTS 1.3, ehrlich): Der Stretcher puffert nichts und liest aus der
 * Datei voraus, er fügt dem Signalweg also KEINE Verzögerung hinzu
 * (`KEY_LOCK_STRETCH_LATENCY_SAMPLES` = 0, im PDC nichts zu kompensieren). Das
 * Kornzentrum ist auf die Zeitachse ausgerichtet; die hörbare Position weicht
 * durch die WSOLA-Suche um höchstens ±`KEY_LOCK_SEARCH_SAMPLES` Quellsamples
 * (≈ ±5,3 ms bei 48 kHz) ab, im Mittel 0 – diese Abweichung wird angegeben,
 * nicht versteckt.
 *
 * Allokationsfrei im Render-Pfad: alle Puffer entstehen im Konstruktor.
 */

/** Kornlänge in Ausgabesamples (≈ 43 ms bei 48 kHz). */
export const KEY_LOCK_WINDOW = 2048;
const HOP = KEY_LOCK_WINDOW >> 1;
/** WSOLA-Suchbereich ± in Quellsamples. */
export const KEY_LOCK_SEARCH_SAMPLES = 256;
/**
 * Zusätzliche Verzögerung des Key-Lock-Signalwegs für den PDC: 0 für WSOLA
 * (keine Pufferung) und für Rubber Band (2048 Samples R3-Latenz bei 48 kHz,
 * durch Vorauslesen aus der geladenen Datei vollständig ausgeglichen; siehe
 * `rubberBandKeyLock.ts`).
 */
export const KEY_LOCK_STRETCH_LATENCY_SAMPLES = 0;
/** Größte Positionsabweichung der hörbaren gegenüber der angezeigten Position (s). */
export function keyLockMaxDeviationSec(sourceRate: number): number {
  return KEY_LOCK_SEARCH_SAMPLES / sourceRate;
}

const SEARCH_STEP = 2;
const CORR_STRIDE = 8;

export interface KeyLockSource {
  left: Float32Array;
  right?: Float32Array;
  loop: boolean;
  loopStart: number;
  loopEnd: number;
}

/** Periodisches Hann (Summe bei 50 % Überlappung exakt 1). */
const WINDOW: Float32Array = (() => {
  const w = new Float32Array(KEY_LOCK_WINDOW);
  for (let i = 0; i < KEY_LOCK_WINDOW; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / KEY_LOCK_WINDOW);
  return w;
})();

/** Liest Quellsample `i` mit Loop-Wicklung; außerhalb der Datei 0. */
function at(buf: Float32Array, i: number, src: KeyLockSource): number {
  const len = buf.length;
  if (src.loop) {
    if (src.loopEnd > src.loopStart) {
      const span = src.loopEnd - src.loopStart;
      if (i >= src.loopEnd) i = src.loopStart + ((i - src.loopStart) % span);
    } else if (len > 0) {
      i %= len;
      if (i < 0) i += len;
    }
  }
  return i >= 0 && i < len ? buf[i] : 0;
}

/** 4-Punkt-Hermite an gebrochener Quellposition. */
function read(buf: Float32Array, pos: number, src: KeyLockSource): number {
  const idx = Math.floor(pos);
  const t = pos - idx;
  const ym1 = at(buf, idx - 1, src);
  const y0 = at(buf, idx, src);
  const y1 = at(buf, idx + 1, src);
  const y2 = at(buf, idx + 2, src);
  const c = (y1 - ym1) * 0.5;
  const v = y0 - y1;
  const w = c + v;
  const a = w + v + (y2 - y0) * 0.5;
  const b = w + a;
  return ((a * t - b) * t + c) * t + y0;
}

/** Quellsample an gebrochener Position (Hermite, Loop-Wicklung) – auch für den Rubber-Band-Pfad. */
export const readKeyLockSource = read;

export class KeyLockStretcher {
  /** Kornanfang (Quellposition) und Fortschritt (Ausgabesamples) je Korn. */
  private startA = 0;
  private jA = 0;
  private activeA = false;
  private startB = 0;
  private jB = 0;
  private activeB = false;
  /** Letzte Ausgabe (für Tests/Diagnose). */
  outL = 0;
  outR = 0;

  /**
   * Startet frisch an `timeline`: ein Korn auf Fensterspitze, damit die Summe
   * sofort 1 ist (kein Einblend-Loch).
   */
  reset(timeline: number, pitchAdvance: number): void {
    this.activeA = false;
    this.activeB = true;
    this.jB = HOP;
    this.startB = timeline - HOP * pitchAdvance;
    this.jA = 0;
    this.startA = 0;
  }

  /**
   * Ein Ausgabesample. `timeline` = aktuelle Deck-Position (Quellsamples),
   * `advance` = Zeitachsen-Schritt (rate × pitchAdvance).
   */
  tick(src: KeyLockSource, timeline: number, advance: number, pitchAdvance: number): void {
    if (!this.activeB || this.jB >= KEY_LOCK_WINDOW) this.reset(timeline, pitchAdvance);
    if (this.jB === HOP) this.startGrain(src, timeline, advance, pitchAdvance);
    const left = src.left;
    const right = src.right;
    let l = 0;
    let r = 0;
    if (this.activeA) {
      const w = WINDOW[this.jA];
      const p = this.startA + this.jA * pitchAdvance;
      const s = read(left, p, src);
      l += w * s;
      r += w * (right ? read(right, p, src) : s);
      if (++this.jA >= KEY_LOCK_WINDOW) this.activeA = false;
    }
    {
      const w = WINDOW[this.jB];
      const p = this.startB + this.jB * pitchAdvance;
      const s = read(left, p, src);
      l += w * s;
      r += w * (right ? read(right, p, src) : s);
      this.jB++;
    }
    this.outL = l;
    this.outR = r;
  }

  /** Neues Korn: B wird A, B beginnt an der Zeitachse (WSOLA-verschoben). */
  private startGrain(src: KeyLockSource, timeline: number, advance: number, pitchAdvance: number): void {
    this.startA = this.startB;
    this.jA = this.jB;
    this.activeA = true;
    // Natürliche Fortsetzung des laufenden Korns (Quellposition ab jetzt).
    const natural = this.startA + this.jA * pitchAdvance;
    // Kornzentrum (in HOP Samples) auf die Zeitachse ausrichten.
    const nominal = timeline + HOP * (advance - pitchAdvance);
    const left = src.left;
    let best = 0;
    let bestScore = -Infinity;
    const n0 = Math.floor(natural);
    const b0 = Math.floor(nominal);
    for (let d = -KEY_LOCK_SEARCH_SAMPLES; d <= KEY_LOCK_SEARCH_SAMPLES; d += SEARCH_STEP) {
      let dot = 0;
      let energy = 1e-12;
      for (let k = 0; k < HOP; k += CORR_STRIDE) {
        const kk = Math.floor(k * pitchAdvance);
        const x = at(left, b0 + d + kk, src);
        dot += x * at(left, n0 + kk, src);
        energy += x * x;
      }
      const score = dot / Math.sqrt(energy);
      // Gleichstand (Stille): die kleinste Verschiebung, sonst käme der nächste Anschlag verfrüht/verspätet.
      if (score > bestScore || (score === bestScore && Math.abs(d) < Math.abs(best))) {
        bestScore = score;
        best = d;
      }
    }
    this.startB = nominal + best;
    this.jB = 0;
  }
}
