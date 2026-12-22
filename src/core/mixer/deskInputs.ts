/**
 * audioMONASTRY · freie Eingangswahl des 8-Kanal-Pults (Betreiber 2026-12-22)
 * ==========================================================================
 * Kein Pultkanal gehört einem Plugin. Jeder Kanalzug wählt seinen Eingang selbst:
 *   ''          frei (kein Eingang)
 *   '<plugin>'  eine der acht Klangquellen (`SOURCE_CHANNEL_NUMBERS`)
 *   'title:<n>' ein Titel aus der Bibliothek auf dem Quellbus n (1..8)
 *
 * „Quellbus" ist nur die interne Leitung (`channelN` in Engine, Worklet und
 * Backend-Main). Ein Titel leiht sich den Bus einer Quelle, die gerade auf keinem
 * Kanal liegt – bei acht Kanälen und acht Bussen ist immer einer frei.
 * Reine Funktionen: Monitor (`MixerDesk`) und Server lesen dieselbe Zuordnung.
 */
import { SOURCE_CHANNEL_NUMBERS, type SourcePluginId } from '../../plugins/sourceChannels';

export const DESK_STRIPS = 8;
export const DESK_SOURCES = Object.keys(SOURCE_CHANNEL_NUMBERS) as SourcePluginId[];
/** Reihenfolge beim Ausleihen: Quellen ohne Step-Muster und Tasten zuerst. */
const BORROW_ORDER: readonly SourcePluginId[] = ['drop', 'song', 'stem', 'sound', 'voice', 'syntisampler', 'drumsampler', 'instru'];

const rec = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export const isDeskSource = (v: unknown): v is SourcePluginId => typeof v === 'string' && Object.hasOwn(SOURCE_CHANNEL_NUMBERS, v);
export const busOfSource = (id: SourcePluginId): number => SOURCE_CHANNEL_NUMBERS[id] - 1;
export const sourceOfBus = (bus: number): SourcePluginId | null => DESK_SOURCES.find((id) => busOfSource(id) === bus) ?? null;

/** Bus (0..7) eines Titel-Eingangs, sonst null. */
export function titleBus(input: unknown): number | null {
  const m = typeof input === 'string' ? /^title:([1-8])$/.exec(input) : null;
  return m ? Number(m[1]) - 1 : null;
}
/** Gültiger Eingang oder ''. */
export const sanitizeInput = (v: unknown): string => (isDeskSource(v) || titleBus(v) !== null ? v as string : '');
/** Quellbus (0..7) eines Eingangs; frei → null. */
export const busOfInput = (v: unknown): number | null => (isDeskSource(v) ? busOfSource(v) : titleBus(v));

/**
 * Eingang je Kanalzug. Stände von vor der freien Wahl (kein `input` gespeichert)
 * behalten für den Mix die alte Reihenfolge, bis der Halter sein Pult öffnet.
 * Liegt ein Bus doppelt, gilt der erste Kanal (nie doppelt summiert).
 */
export function deskInputs(desk: unknown): string[] {
  const raw = rec(desk).channels;
  const channels = Array.isArray(raw) ? raw.map(rec) : [];
  const legacy = !channels.some((c) => typeof c.input === 'string');
  const seen = new Set<number>();
  return Array.from({ length: DESK_STRIPS }, (_, i) => {
    const input = legacy ? sourceOfBus(i) ?? '' : sanitizeInput(channels[i]?.input);
    const bus = busOfInput(input);
    if (bus === null || seen.has(bus)) return '';
    seen.add(bus);
    return input;
  });
}

/** Quellbus je Kanalzug (0..7 oder null = frei). */
export const deskBuses = (desk: unknown): (number | null)[] => deskInputs(desk).map(busOfInput);

/** Freier Bus für einen Titel; ausgeschaltete Quellen zuerst. */
function pickTitleBus(inputs: readonly string[], isOn: (id: string) => boolean): number | null {
  const used = new Set(inputs.map(busOfInput));
  const free = BORROW_ORDER.filter((id) => !used.has(busOfSource(id)));
  const id = free.find((x) => !isOn(x)) ?? free[0];
  return id ? busOfSource(id) : null;
}

/**
 * Eingang eines Kanals wählen. `want`: '' | Quelle | 'title'. Eine Quelle, die schon
 * auf einem anderen Kanal liegt, zieht um. Ein Titel auf dem Bus einer gewählten
 * Quelle bekommt einen anderen freien Bus (der Kanal bleibt derselbe).
 */
export function selectDeskInput(inputs: readonly string[], strip: number, want: string, isOn: (id: string) => boolean): string[] {
  const next = inputs.map(sanitizeInput);
  if (strip < 0 || strip >= next.length) return next;
  if (want === 'title') {
    if (titleBus(next[strip]) !== null) return next;
    next[strip] = '';
    const bus = pickTitleBus(next, isOn);
    if (bus !== null) next[strip] = `title:${bus + 1}`;
    return next;
  }
  if (!isDeskSource(want)) { next[strip] = ''; return next; }
  for (let i = 0; i < next.length; i++) if (next[i] === want) next[i] = '';
  next[strip] = want;
  const clash = next.findIndex((v, i) => i !== strip && titleBus(v) === busOfSource(want));
  if (clash >= 0) {
    next[clash] = '';
    const bus = pickTitleBus(next, isOn);
    if (bus !== null) next[clash] = `title:${bus + 1}`;
  }
  return next;
}

/** Eingeschaltete Quellen ohne Kanal auf die ersten freien Kanäle legen; `removed` = vom Nutzer abgenommen. */
export function autoPatchInputs(inputs: readonly string[], isOn: (id: string) => boolean, removed: readonly string[]): string[] {
  let next = inputs.map(sanitizeInput);
  for (const id of DESK_SOURCES) {
    if (!isOn(id) || removed.includes(id) || next.includes(id)) continue;
    const free = next.indexOf('');
    if (free < 0) break;
    next = selectDeskInput(next, free, id, isOn);
  }
  return next;
}
