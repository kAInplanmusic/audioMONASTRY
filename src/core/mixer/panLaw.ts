/**
 * Gemeinsames Pan-Gesetz für Backend-Main (PA-Referenz) und lokalen V2-Monitor
 * (Betreiber 2026-12-14: der Monitor des Halters klingt wie die PA).
 *
 * Linear/Balance: Mitte = Einheit (L = R = 1), nach rechts wird links linear
 * abgesenkt (1 − p), nach links rechts (1 + p). Kein Gleichleistungsgesetz.
 * Allokationsfrei, reine Funktionen (im Audio-Thread nutzbar).
 */
export function panGainLeft(pan: number): number {
  return pan > 0 ? 1 - pan : 1;
}

export function panGainRight(pan: number): number {
  return pan < 0 ? 1 + pan : 1;
}
