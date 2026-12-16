/**
 * audioMONASTRY · DJ-Kopfhörerausgang (TODO G7)
 * ==============================================
 * Zweiter, privater Ausgang des V2-Monitors für den Mixer-Halter
 * (Pioneer-Logik): Kopfhörer = Cue-Bus (pre-fader, nur gecuete Kanäle) und
 * Main über den Cue/Mix-Regler überblendet, mit eigener Kopfhörerlautstärke.
 *
 *   mix 0 → nur Cue · mix 1 → nur Main · dazwischen linear
 *
 * Liest nur fertige Puffer (Cue nach der Cue-PDC, Main nach der Master-Kette)
 * und schreibt in eigene Puffer – der Main-Monitorausgang wird nicht berührt
 * und erhält keine zusätzliche Latenz. Allokationsfrei im Render (Puffer
 * werden im Konstruktor bzw. über `ensureCapacity` außerhalb des Hot-Path
 * angelegt; nur eine größere Blocklänge als je zuvor zieht einmalig nach).
 * Pegeländerungen rampen linear über einen Block (klickfrei, ohne Vorlauf).
 */

const clamp01 = (v: unknown, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : fallback;

export class HeadphoneCueMixer {
  private bufL: Float32Array;
  private bufR: Float32Array;
  private readonly out: Float32Array[];
  private enabled = false;
  private targetCue = 0;
  private targetMain = 0;
  private curCue = 0;
  private curMain = 0;

  constructor(blockSize = 128) {
    this.bufL = new Float32Array(Math.max(1, blockSize));
    this.bufR = new Float32Array(Math.max(1, blockSize));
    this.out = [this.bufL, this.bufR];
  }

  get isEnabled(): boolean { return this.enabled; }

  /** Puffer außerhalb des Audio-Threads vorab vergrößern. */
  ensureCapacity(length: number): void {
    if (length <= this.bufL.length) return;
    this.bufL = new Float32Array(length);
    this.bufR = new Float32Array(length);
    this.out[0] = this.bufL;
    this.out[1] = this.bufR;
  }

  /** `null` = kein Kopfhörerausgang (still). Ungültige Werte behalten den letzten Stand. */
  setTarget(cfg: { mix: number; gain: number } | null | undefined): void {
    if (!cfg) {
      this.enabled = false;
      this.targetCue = 0;
      this.targetMain = 0;
      return;
    }
    if (!Number.isFinite(cfg.mix) || !Number.isFinite(cfg.gain)) return;
    const mix = clamp01(cfg.mix, 0);
    const gain = clamp01(cfg.gain, 0);
    if (!this.enabled) { this.curCue = 0; this.curMain = 0; }
    this.enabled = true;
    this.targetCue = gain * (1 - mix);
    this.targetMain = gain * mix;
  }

  /** Aktuelle Zielgewichte (Diagnose/Tests). */
  get weights(): { cue: number; main: number } { return { cue: this.targetCue, main: this.targetMain }; }

  /**
   * Rendert den Kopfhörerblock. Ohne Freigabe (und nach abgeklungener Rampe)
   * still. Liefert immer dieselben Puffer (gelten bis zum nächsten Render).
   */
  render(cue: Float32Array[] | null, main: Float32Array[] | null, length: number): Float32Array[] {
    this.ensureCapacity(length);
    const l = this.bufL;
    const r = this.bufR;
    const c0 = this.curCue, m0 = this.curMain;
    const c1 = this.targetCue, m1 = this.targetMain;
    if (c0 === 0 && m0 === 0 && c1 === 0 && m1 === 0) {
      l.fill(0, 0, length);
      r.fill(0, 0, length);
      return this.out;
    }
    const cl = cue?.[0] ?? null, cr = cue?.[1] ?? cl;
    const ml = main?.[0] ?? null, mr = main?.[1] ?? ml;
    const dc = (c1 - c0) / length, dm = (m1 - m0) / length;
    for (let i = 0; i < length; i++) {
      const wc = c0 + dc * (i + 1);
      const wm = m0 + dm * (i + 1);
      l[i] = (cl ? cl[i] * wc : 0) + (ml ? ml[i] * wm : 0);
      r[i] = (cr ? cr[i] * wc : 0) + (mr ? mr[i] * wm : 0);
    }
    this.curCue = c1;
    this.curMain = m1;
    return this.out;
  }
}
