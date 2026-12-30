/**
 * Einzige Quelle der Kanalnummern der Quell-Plugins (TODO 2.x
 * „Kanalnummern der Quell-Plugins vereinheitlichen").
 *
 * Vertrag: drop=1, song=2, drumsampler=3, syntisampler=4, instru=5, voice=6,
 * sound=7, stem=8. Adapter, Signalvertrag (`pluginContract`),
 * `BACKEND_MAIN_ADAPTERS` (R10) und `watchdogNotice` lesen von hier.
 * Bewusst ohne Importe, damit auch Worklet-nahe Module es nutzen können.
 */
export const SOURCE_CHANNEL_NUMBERS = Object.freeze({
  drop: 1,
  song: 2,
  drumsampler: 3,
  syntisampler: 4,
  instru: 5,
  voice: 6,
  sound: 7,
  stem: 8,
} as const);

export type SourcePluginId = keyof typeof SOURCE_CHANNEL_NUMBERS;

/**
 * Die acht Pultkanäle (Titel/Decks) haben eigene Leitungen hinter den Quell-Plugins
 * (Betreiber 2026-12-30): `desk1`..`desk8` sind keine Plugins, nur Beiträge zum Main.
 */
export const DESK_LINE_NUMBERS = Object.freeze({
  desk1: 9, desk2: 10, desk3: 11, desk4: 12, desk5: 13, desk6: 14, desk7: 15, desk8: 16,
} as const);
export type DeskLineId = keyof typeof DESK_LINE_NUMBERS;
export const DESK_LINES = Object.keys(DESK_LINE_NUMBERS) as DeskLineId[];
export const isDeskLine = (id: unknown): id is DeskLineId => typeof id === 'string' && Object.hasOwn(DESK_LINE_NUMBERS, id);

/** Engine-Track (`channelN`) eines Quell-Plugins. */
function sourceChannelOf<P extends SourcePluginId>(id: P): `channel${(typeof SOURCE_CHANNEL_NUMBERS)[P]}` {
  return `channel${SOURCE_CHANNEL_NUMBERS[id]}` as `channel${(typeof SOURCE_CHANNEL_NUMBERS)[P]}`;
}

export const SOURCE_CHANNEL = Object.freeze({
  drop: sourceChannelOf('drop'),
  song: sourceChannelOf('song'),
  drumsampler: sourceChannelOf('drumsampler'),
  syntisampler: sourceChannelOf('syntisampler'),
  instru: sourceChannelOf('instru'),
  voice: sourceChannelOf('voice'),
  sound: sourceChannelOf('sound'),
  stem: sourceChannelOf('stem'),
} as const);
