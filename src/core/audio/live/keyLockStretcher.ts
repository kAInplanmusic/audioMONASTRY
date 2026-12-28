/**
 * F2 Key Lock (Master Tempo): WSOLA-Time-Stretch für die DJ-Deck-Stimme im V2-Sink.
 *
 * Bis 64 kHz nur RÜCKFALL: dort dehnt Rubber Band R3 per WASM (`rubberBandKeyLock.ts`), WSOLA
 * greift, solange das WASM nicht geladen ist. Darüber ist WSOLA der Hauptweg (Betreiber
 * 2026-12-28, zwei Decks Rubber Band sprengen bei 96 kHz das Blockbudget) und rechnet mit
 * längerem Korn und weiterem Suchbereich, sonst blieben Bässe nicht auf ihrer Tonhöhe.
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
 * (≈ ±5,3 ms bei 48 kHz) ab, über 64 kHz Ausgabe um ±`WIDE_SEARCH_SEC`, im Mittel 0 –
 * diese Abweichung wird angegeben, nicht versteckt.
 *
 * Allokationsfrei im Render-Pfad: alle Puffer entstehen im Konstruktor.
 */

/** Kornlänge in Ausgabesamples (≈ 43 ms bei 48 kHz). */
export const KEY_LOCK_WINDOW = 2048;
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

/** Ab hier (Ausgaberate, ausschließlich) ist WSOLA der Hauptweg, siehe oben. */
export const RUBBER_BAND_MAX_RATE = 64_000;
/** Suchbereich ± darüber: eine halbe Periode bei 45 Hz, damit auch Bässe phasenrichtig anschließen. */
const WIDE_SEARCH_SEC = 0.011;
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
function hann(size: number): Float32Array {
  const w = new Float32Array(size);
  for (let i = 0; i < size; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);
  return w;
}
const WINDOW = hann(KEY_LOCK_WINDOW);
const WIDE_WINDOW = hann(KEY_LOCK_WINDOW * 2);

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
  private readonly window: Float32Array;
  private readonly hop: number;
  /** Suchbereich ± in Ausgabesamples (× `pitchAdvance` = Quellsamples); 0 = `KEY_LOCK_SEARCH_SAMPLES`. */
  private readonly wideSearch: number;

  constructor(ctxRate = 48_000) {
    const wide = ctxRate > RUBBER_BAND_MAX_RATE;
    this.window = wide ? WIDE_WINDOW : WINDOW;
    this.hop = this.window.length >> 1;
    this.wideSearch = wide ? WIDE_SEARCH_SEC * ctxRate : 0;
  }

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
    this.jB = this.hop;
    this.startB = timeline - this.hop * pitchAdvance;
    this.jA = 0;
    this.startA = 0;
  }

  /**
   * Ein Ausgabesample. `timeline` = aktuelle Deck-Position (Quellsamples),
   * `advance` = Zeitachsen-Schritt (rate × pitchAdvance).
   */
  tick(src: KeyLockSource, timeline: number, advance: number, pitchAdvance: number): void {
    if (!this.activeB || this.jB >= this.window.length) this.reset(timeline, pitchAdvance);
    if (this.jB === this.hop) this.startGrain(src, timeline, advance, pitchAdvance);
    const left = src.left;
    const right = src.right;
    let l = 0;
    let r = 0;
    if (this.activeA) {
      const w = this.window[this.jA];
      const p = this.startA + this.jA * pitchAdvance;
      const s = read(left, p, src);
      l += w * s;
      r += w * (right ? read(right, p, src) : s);
      if (++this.jA >= this.window.length) this.activeA = false;
    }
    {
      const w = this.window[this.jB];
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
    // Kornzentrum (in `hop` Samples) auf die Zeitachse ausrichten.
    const nominal = timeline + this.hop * (advance - pitchAdvance);
    const n0 = Math.floor(natural);
    const b0 = Math.floor(nominal);
    this.best = 0;
    this.bestScore = -Infinity;
    if (this.wideSearch === 0) {
      for (let d = -KEY_LOCK_SEARCH_SAMPLES; d <= KEY_LOCK_SEARCH_SAMPLES; d += SEARCH_STEP) this.score(src, b0, n0, d, pitchAdvance, CORR_STRIDE);
    } else {
      // Weiter Bereich grob, dann um den besten Treffer genau: gleiche Rechenzeit wie oben.
      const reach = Math.round(this.wideSearch * pitchAdvance);
      const step = Math.max(1, reach >> 7);
      for (let d = 0; d <= reach; d += step) {
        this.score(src, b0, n0, d, pitchAdvance, CORR_STRIDE * 2);
        if (d > 0) this.score(src, b0, n0, -d, pitchAdvance, CORR_STRIDE * 2);
      }
      const coarse = this.best;
      for (let d = coarse - step + 1; d < coarse + step; d++) this.score(src, b0, n0, d, pitchAdvance, CORR_STRIDE * 2);
    }
    this.startB = nominal + this.best;
    this.jB = 0;
  }

  private best = 0;
  private bestScore = -Infinity;
  /** Ähnlichkeit des um `d` verschobenen Korns mit der natürlichen Fortsetzung; merkt sich die beste. */
  private score(src: KeyLockSource, b0: number, n0: number, d: number, pitchAdvance: number, stride: number): void {
    const left = src.left;
    let dot = 0;
    let energy = 1e-12;
    for (let k = 0; k < this.hop; k += stride) {
      const kk = Math.floor(k * pitchAdvance);
      const x = at(left, b0 + d + kk, src);
      dot += x * at(left, n0 + kk, src);
      energy += x * x;
    }
    const score = dot / Math.sqrt(energy);
    // Gleichstand (Stille): die kleinste Verschiebung, sonst käme der nächste Anschlag verfrüht/verspätet.
    if (score > this.bestScore || (score === this.bestScore && Math.abs(d) < Math.abs(this.best))) {
      this.bestScore = score;
      this.best = d;
    }
  }
}
