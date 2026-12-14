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
export type SourceChannelNumber = (typeof SOURCE_CHANNEL_NUMBERS)[SourcePluginId];
export type SourceChannel = `channel${SourceChannelNumber}`;

/** Engine-Track (`channelN`) eines Quell-Plugins. */
export function sourceChannelOf<P extends SourcePluginId>(id: P): `channel${(typeof SOURCE_CHANNEL_NUMBERS)[P]}` {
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
