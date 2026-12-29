/** „Für den DJ“ im Browser: Liste lesen, vorschlagen, entscheiden. Die Liste selbst gehört dem Server. */
import { useSyncExternalStore } from 'react';
import type { DropDraft } from '../core/drop/dropPlanner';
import type { HandoffEntry, HandoffState } from '../core/session/djHandoff';
import { webRTCManager } from './WebRTCManager';

const REASONS: Record<string, string> = {
  'not-holder': 'Nur der Halter des Plugins darf vorschlagen.', 'not-dj': 'Nur wer den Mixer hält, darf entscheiden.',
  'title-gone': 'Der Titel liegt nicht mehr auf dem Pult.', expired: 'Der Vorschlag ist verfallen.',
  'already-decided': 'Der Vorschlag ist schon entschieden.', unknown: 'Den Vorschlag gibt es nicht mehr.',
  offline: 'Keine Verbindung zum Studio.', timeout: 'Der Server antwortet nicht.', forbidden: 'Dafür fehlt dir das Recht.',
};
export const handoffError = (reason?: string): string => REASONS[reason ?? ''] ?? 'Das hat nicht geklappt.';

export const useDjHandoff = (): HandoffState => useSyncExternalStore(webRTCManager.subscribeHandoff, webRTCManager.getHandoff, webRTCManager.getHandoff);

/** Drop beim DJ einreichen (`error` = verständlicher Grund). */
export async function proposeDrop(draft: DropDraft): Promise<{ entry?: HandoffEntry; error?: string; reason?: string }> {
  const r = await webRTCManager.requestHandoff('propose', { origin: 'drop', ...draft }, 'drop');
  return r.ok && r.entry ? { entry: r.entry } : { error: handoffError(r.reason), reason: r.reason };
}
export const withdrawDrop = (id: string) => webRTCManager.requestHandoff('withdraw', { id }, 'drop');

/** Das offene Pult führt freigegebene Einträge aus; `null` = angenommen, sonst Hinweis. */
type Accept = (entry: HandoffEntry) => Promise<string | null>;
let accept: Accept | null = null;
export function onAcceptHandoff(fn: Accept): () => void {
  accept = fn;
  return () => { if (accept === fn) accept = null; };
}
export const acceptHandoff = (entry: HandoffEntry): Promise<string | null> => (accept ? accept(entry) : Promise.resolve('Das Mischpult ist nicht geöffnet.'));

/**
 * Fertiges Audio (voiceMONK, songMONK) für den DJ bereitlegen. Nur nach dem Speichern auf dem
 * Server aufrufen: in der Liste steht ausschließlich die Server-Adresse.
 */
export async function offerAudio(origin: 'voice' | 'song', audio: { url: string; name: string; seconds: number; sampleId?: string }): Promise<string | null> {
  const s = Math.round(audio.seconds);
  const r = await webRTCManager.requestHandoff('propose', { origin, title: audio.name, detail: `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} min`, audio }, origin);
  return r.ok ? null : handoffError(r.reason);
}
/** Neueste Erzeugung eines Plugins (▶ im Streifen, nur auf diesem Gerät). */
export const latestAudio = (origin: 'voice' | 'song') => webRTCManager.getHandoff().entries.filter((e) => e.origin === origin && e.audio).at(-1)?.audio ?? null;
