/**
 * Taktausgleich zwischen Studio und Ausgabegerät (TODO 5.4). Beide haben eigene
 * Quarze; ohne Ausgleich liefe der Puffer am Gerät nach Minuten leer oder voll.
 * `DriftController` liest den Füllstand und regelt die Abspielrate um höchstens
 * 0,1 %; `DriftResampler` rechnet alle Kanäle mit derselben Kurve um (auch
 * zwischen verschiedenen Raten). Rein, ohne Browser.
 */
export const DRIFT_MAX_PPM = 1000;
const KP = 0.02, KI = 1e-4, SMOOTH_S = 2;

export class DriftController {
  private smooth = 0;
  private integral = 0;
  ppm = 0;
  constructor(private readonly targetS: number) {}
  /** Füllstand am Gerät nach jedem Block; positiv = Gerät liest langsamer, es braucht weniger Samples. */
  update(queuedS: number, dtS: number): number {
    if (!Number.isFinite(queuedS) || !(dtS > 0)) return this.ppm;
    this.smooth += (queuedS - this.targetS - this.smooth) * Math.min(1, dtS / SMOOTH_S);
    const limit = DRIFT_MAX_PPM / 1e6;
    this.integral = Math.max(-limit, Math.min(limit, this.integral + KI * this.smooth * dtS));
    this.ppm = Math.max(-limit, Math.min(limit, KP * this.smooth + this.integral)) * 1e6;
    return this.ppm;
  }
}

const TAPS = 32, HALF = TAPS / 2, PHASES = 256, KAISER_BETA = 8;

function bessel0(x: number): number {
  let sum = 1, term = 1;
  for (let k = 1; k < 30; k++) { term *= (x / (2 * k)) ** 2; sum += term; }
  return sum;
}

/** Gefensterter Sinc je Zwischenlage, jede Lage auf Gleichpegel 1 normiert. */
function kernelTable(cutoff: number): Float64Array {
  const table = new Float64Array((PHASES + 1) * TAPS);
  for (let p = 0; p <= PHASES; p++) {
    let sum = 0;
    for (let t = 0; t < TAPS; t++) {
      const x = t - HALF + 1 - p / PHASES, a = Math.PI * cutoff * x, r = x / HALF;
      const h = (x === 0 ? 1 : Math.sin(a) / a) * (Math.abs(r) >= 1 ? 0 : bessel0(KAISER_BETA * Math.sqrt(1 - r * r)));
      table[p * TAPS + t] = h; sum += h;
    }
    for (let t = 0; t < TAPS; t++) table[p * TAPS + t] /= sum;
  }
  return table;
}

export class DriftResampler {
  private readonly nominal: number;
  private readonly table: Float64Array;
  private readonly kernel = new Float64Array(TAPS);
  private readonly history: Float32Array[];
  private filled = HALF - 1;
  private position = HALF - 1;
  constructor(readonly channels: number, inRate: number, outRate: number, private readonly maxInput: number) {
    this.nominal = inRate / outRate;
    this.table = kernelTable(Math.min(1, 1 / this.nominal) * 0.97);
    this.history = Array.from({ length: channels }, () => new Float32Array(maxInput + 2 * TAPS + 8));
  }
  /** Höchstzahl Ausgabe-Frames je Aufruf (für die Puffergröße des Aufrufers). */
  get maxOutput(): number { return Math.ceil(this.maxInput / this.nominal * 1.01) + 2; }
  /** Block umrechnen und ab `offset` ablegen; liefert die Zahl erzeugter Frames. Keine Allokation. */
  process(input: readonly Float32Array[], frames: number, ppm: number, out: readonly Float32Array[], offset: number): number {
    if (input.length !== this.channels || frames > this.maxInput) throw new RangeError('Invalid resampler block');
    for (let c = 0; c < this.channels; c++) this.history[c].set(input[c].length === frames ? input[c] : input[c].subarray(0, frames), this.filled);
    this.filled += frames;
    const step = this.nominal * (1 + ppm / 1e6);
    let n = offset;
    while (Math.floor(this.position) + HALF < this.filled) {
      const base = Math.floor(this.position), phase = (this.position - base) * PHASES;
      const p = Math.floor(phase), f = phase - p, a = p * TAPS, start = base - HALF + 1;
      for (let t = 0; t < TAPS; t++) this.kernel[t] = this.table[a + t] + f * (this.table[a + TAPS + t] - this.table[a + t]);
      for (let c = 0; c < this.channels; c++) {
        const h = this.history[c];
        let sum = 0;
        for (let t = 0; t < TAPS; t++) sum += h[start + t] * this.kernel[t];
        out[c][n] = sum;
      }
      n++;
      this.position += step;
    }
    const drop = Math.max(0, Math.min(Math.floor(this.position) - HALF + 1, this.filled));
    if (drop) {
      for (const h of this.history) h.copyWithin(0, drop, this.filled);
      this.filled -= drop; this.position -= drop;
    }
    return n - offset;
  }
}
