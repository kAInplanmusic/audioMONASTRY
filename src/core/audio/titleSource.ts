/**
 * Titel laden: ein Weg für Decks, Pultkanäle und Analyse.
 *  - Lange DJ-Sets erscheinen als Teile (`<url>#teil=2/7`). Geladen und dekodiert wird nur der Teil – ein
 *    Set von einer Stunde bräuchte sonst über 1 GB Arbeitsspeicher und liefe auf keinem Handy.
 *  - Drosselung und Aussetzer werden wiederholt; jeder andere Fehler bekommt einen verständlichen Text.
 */
import type { MusicTrack } from '../../data/musicLibrary';

export const PART_SECONDS = 600;
/** Bis hierher bleibt ein Titel ganz (auch lange Remixe). */
export const WHOLE_LIMIT_SECONDS = 900;

export class TitleLoadError extends Error {
  override name = 'TitleLoadError';
}

/** Lange MP3s in Teile zerlegen; alles andere bleibt, wie es ist. */
export function splitLongTitle(track: MusicTrack): MusicTrack[] {
  const seconds = track.duration ?? 0;
  if (!(seconds > WHOLE_LIMIT_SECONDS) || !/\.mp3$/i.test(track.url)) return [track];
  const n = Math.ceil(seconds / PART_SECONDS);
  return Array.from({ length: n }, (_, i) => ({
    ...track, id: `${track.id}#${i + 1}`, name: `${track.name} · Teil ${i + 1}/${n}`, url: `${track.url}#teil=${i + 1}/${n}`, duration: seconds / n,
  }));
}

export function parseTitleUrl(url: string): { url: string; part: number; parts: number } {
  const m = /^(.*)#teil=(\d+)\/(\d+)$/.exec(url);
  const part = Number(m?.[2]), parts = Number(m?.[3]);
  return m && part >= 1 && part <= parts ? { url: m[1], part, parts } : { url, part: 1, parts: 1 };
}

const statusText = (status: number): string => {
  if (status === 401 || status === 403) return 'Anmeldung abgelaufen – bitte neu anmelden.';
  if (status === 404) return 'Die Datei fehlt auf dem Server.';
  return `Der Server liefert die Datei gerade nicht (Fehler ${status}).`;
};
const RETRY = new Set([429, 502, 503, 504]);

async function request(url: string, range: string | null, deps: { fetchImpl: typeof fetch; sleep: (ms: number) => Promise<void> }): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    let status = 0;
    try {
      const res = await deps.fetchImpl(url, range ? { headers: { Range: range } } : undefined);
      if (res.ok) return res;
      status = res.status;
    } catch { /* Netz weg: unten wiederholen */ }
    if (attempt >= 3 || (status !== 0 && !RETRY.has(status))) {
      throw new TitleLoadError(status ? statusText(status) : 'Keine Verbindung zum Server.');
    }
    await deps.sleep(600 * 2 ** attempt);
  }
}

/** Audiodaten eines Titels oder Titelteils. */
export async function fetchTitleData(source: string, options: { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<ArrayBuffer> {
  const deps = { fetchImpl: options.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a)), sleep: options.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); })) };
  const { url, part, parts } = parseTitleUrl(source);
  if (parts === 1) return (await request(url, null, deps)).arrayBuffer();
  const probe = await request(url, 'bytes=0-0', deps);
  const total = Number(/\/(\d+)$/.exec(probe.headers.get('content-range') ?? '')?.[1]);
  void probe.body?.cancel().catch(() => undefined);
  if (probe.status !== 206 || !(total > 0)) throw new TitleLoadError('Der Server kann diesen langen Titel nicht in Teilen liefern.');
  const at = (k: number) => Math.floor((total * k) / parts);
  return (await request(url, `bytes=${at(part - 1)}-${at(part) - 1}`, deps)).arrayBuffer();
}

/** Dekodieren mit verständlichem Fehler. */
export async function decodeTitle(data: ArrayBuffer, ctx: Pick<BaseAudioContext, 'decodeAudioData'>): Promise<AudioBuffer> {
  try {
    return await new Promise<AudioBuffer>((resolve, reject) => { const p = ctx.decodeAudioData(data, resolve, reject); if (p && typeof p.catch === 'function') p.catch(reject); });
  } catch {
    throw new TitleLoadError('Dieser Browser kann die Datei nicht abspielen (Format defekt oder nicht unterstützt).');
  }
}

export const titleErrorText = (error: unknown): string => (error instanceof TitleLoadError ? error.message : 'Unbekannter Fehler beim Laden.');
