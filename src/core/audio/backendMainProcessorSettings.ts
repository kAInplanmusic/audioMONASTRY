import { DESK_LINES, isDeskLine } from '../../plugins/sourceChannels';

/** Settings namespace for the shared Main. Independent of private monitor controls. */
const MAIN_PROCESSOR_IDS = ['eq', 'dsp', 'effect', 'spatial', 'mixer', 'master'] as const;
export type MainProcessorId = typeof MAIN_PROCESSOR_IDS[number];
/** Alles, was in den Main fließt: die acht Quell-Plugins und die acht Titelkanäle des Pults. */
export const MAIN_SOURCE_IDS: readonly string[] = ['drop', 'song', 'drumsampler', 'syntisampler', 'instru', 'voice', 'sound', 'stem', ...DESK_LINES];
export const mainSourceLabel = (id: string): string => (isDeskLine(id) ? `Titel Kanal ${id.slice(4)}` : `${id}MONK`);
export function isMainProcessor(id: string): id is MainProcessorId { return (MAIN_PROCESSOR_IDS as readonly string[]).includes(id); }

/** Legacy monitor panels save their own root settings; retain the independent Main section. */
export function preserveMainSettings(id: string, next: object, previous: Record<string, unknown> | null): object {
  if (!isMainProcessor(id) || Object.hasOwn(next, 'backendMain') || !previous?.backendMain) return next;
  return { ...next, backendMain: previous.backendMain };
}
