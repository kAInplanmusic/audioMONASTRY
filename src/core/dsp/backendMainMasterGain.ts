/**
 * TODO 3.5 Lücke 4 / AGENTS.md #8: EINE Quelle für den Master-Gain des Backend-Main.
 *
 * Einstellung: masterMONK-Session-Settings `backendMain.gain` (linear 0..2) bzw.
 * `backendMain.masterVolumeDb`; wirksam nur, wenn masterMONK aktiv ist (Halter PRO
 * oder gültige Delegation), sonst Einheit. Position in beiden Ketten: nach dem
 * 12-Band-Haupt-EQ, direkt vor dem Limiter. Wechsel gleiten linear über 5 ms.
 * Backend-Main (`server/backendMainProcessors.ts`) und Browser-Monitor
 * (`V2MonitorGraph`) nutzen Auswertung und Rampe nur von hier.
 */

const rec = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Linearer Master-Gain (0..2) aus den masterMONK-Parametern, exakt wie Backend-Main. */
export function backendMainMasterGain(pluginActive: boolean | undefined, parameters: unknown): number {
  if (!pluginActive) return 1;
  const p = rec(parameters);
  const db = typeof p.masterVolumeDb === 'number' && Number.isFinite(p.masterVolumeDb) ? Math.pow(10, p.masterVolumeDb / 20) : 1;
  const fallback = Math.min(2, db);
  return typeof p.gain === 'number' && Number.isFinite(p.gain) ? Math.max(0, Math.min(2, p.gain)) : fallback;
}

/**
 * TODO 3.5 (c): wirksamer Ausgangs-Gain = masterMONK-Gain × Pult-Master-Fader
 * (`deskMasterLevel`, bereits geklemmt). Gleiche Reihenfolge in Backend und Monitor (bitgleich).
 */
export function mainOutputGain(masterGain: number, deskLevel: number): number {
  return masterGain * deskLevel;
}

/** Rampendauer (5 ms) wie die übrigen Backend-Main-Umschaltungen. */
export const BACKEND_MAIN_GAIN_RAMP_SEC = 0.005;

/**
 * Lineare Gain-Rampe des Backend-Main. Startwert = erstes Ziel (kein Einblenden),
 * danach 5 ms je Zieländerung. Allokationsfrei: schreibt in einen vom Aufrufer
 * vorab angelegten Puffer.
 */
export class BackendMainGainRamp {
  private value = Number.NaN;
  private target = Number.NaN;
  private remaining = 0;

  fill(target: number, sampleRate: number, out: Float32Array, length: number): void {
    if (Number.isNaN(this.value)) { this.value = target; this.target = target; this.remaining = 0; }
    if (this.target !== target) { this.target = target; this.remaining = Math.max(1, Math.round(sampleRate * BACKEND_MAIN_GAIN_RAMP_SEC)); }
    for (let i = 0; i < length; i++) {
      if (this.remaining > 0) { this.value += (this.target - this.value) / this.remaining; this.remaining--; }
      out[i] = this.value;
    }
  }

  reset(): void { this.value = Number.NaN; this.target = Number.NaN; this.remaining = 0; }
}
