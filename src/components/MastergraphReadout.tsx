/**
 * UI2-P1-002 · Mastergraph = reine Ansicht
 * Zeit, Takt.Schlag und Lautheit des Main-Ausgangs. Keine Bedienelemente:
 * Ton auf Main startet nur ▶ im mixerMONK. Abgefragt wird im UI-Takt, nie im
 * Audio-Thread; die Werte kommen aus der Engine, nicht aus lokalem UI-State.
 */
export interface TransportReadout {
  /** mm:ss */
  time: string;
  /** Takt.Schlag, 1-basiert (Taktart des Projekts; x/8 zählt Achtel). */
  position: string;
}

export function transportReadout(seconds: number, bpm: number, beatsPerBar = 4, beatUnit: 4 | 8 = 4): TransportReadout {
  const sec = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tempo = Number.isFinite(bpm) && bpm > 0 ? bpm : 120;
  // BPM zählt Viertel; bei x/8 ist der Schlag die Achtel.
  const beats = Math.floor(((sec * tempo) / 60) * (beatUnit / 4) + 1e-9);
  const bar = Math.floor(beats / beatsPerBar) + 1;
  const beat = (beats % beatsPerBar) + 1;
  const whole = Math.floor(sec);
  const mm = String(Math.floor(whole / 60)).padStart(2, '0');
  const ss = String(whole % 60).padStart(2, '0');
  return { time: `${mm}:${ss}`, position: `${bar}.${beat}` };
}

/** LUFS-Anzeige: unter -70 (Stille/kein Messwert) als „—". */
export function lufsLabel(value: number): string {
  return Number.isFinite(value) && value > -70 && value !== 0 ? value.toFixed(1) : '—';
}

