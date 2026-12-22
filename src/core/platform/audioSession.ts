/**
 * iPhone/iPad: Ton-Sitzung festlegen (Audio Session API, nur WebKit).
 *
 * Ohne Angabe behandelt iOS Web Audio wie einen Klingelton: Der Stummschalter schaltet es aus. Mit offenem
 * Mikrofon muss es `play-and-record` sein, sonst nimmt das Gerät nicht auf. Andere Browser: keine Wirkung.
 */
export function setAudioSession(type: 'playback' | 'play-and-record'): void {
  try {
    const session = (globalThis.navigator as Navigator & { audioSession?: { type: string } } | undefined)?.audioSession;
    if (session && session.type !== type) session.type = type;
  } catch { /* vom Gerät abgelehnt: Standardverhalten bleibt */ }
}
