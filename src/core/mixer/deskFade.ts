/**
 * Einblenden am Pult (Sprach-/KI-Befehl „fade_in_main“, Mixer-Adapter): das offene Pult
 * bewegt den echten Fader, damit Main, Monitor und Anzeige dasselbe tun.
 */
export interface DeskFadeRequest { seconds: number; /** Pultkanal 0..7; fehlt → Main-Fader. */ channel?: number }
/** `null` = läuft, sonst der Grund, warum nicht. */
type Handler = (req: DeskFadeRequest) => string | null;

let handler: Handler | null = null;

export function onDeskFade(fn: Handler): () => void {
  handler = fn;
  return () => { if (handler === fn) handler = null; };
}

/** Aus Befehlsparametern: Dauer 1..120 s (Standard 4), Kanal 1..8 oder „channel3“, ohne Kanal der Main. */
export function requestDeskFade(p: { seconds?: unknown; channel?: unknown }): void {
  const wanted = String(p.channel ?? '').trim(), n = /^(?:ch(?:annel)?)?\s*([1-8])$/i.exec(wanted);
  if (wanted && !n) throw new Error('Kanal 1–8 angeben.');
  const seconds = Math.max(1, Math.min(120, Number(p.seconds) || 4));
  const refused = handler ? handler({ seconds, ...(n ? { channel: Number(n[1]) - 1 } : {}) }) : 'Das Mischpult ist nicht geöffnet.';
  if (refused) throw new Error(refused);
}
