/** Backend Main wire protocol, version 1 (input magic BMA1, optional BMA2 headroom packets). All integer fields are little endian. */
export const BACKEND_MAIN_PATH = '/api/main-audio';
export const BACKEND_MAIN_HEADER_BYTES = 16;
export const BACKEND_MAIN_RATES = [48000, 96000, 192000] as const;
export type BackendMainRate = typeof BACKEND_MAIN_RATES[number];
export type BackendMainRole = 'contributor' | 'pa' | 'monitor';
export interface BackendMainReady { type: 'ready'; sampleRate: BackendMainRate; channels: 2; format: 's24le'; frame: number }
export interface BackendMainChunk { type: 'chunk'; sequence: number; startFrame: number; frames: number; sampleRate: BackendMainRate; format: 'flac' | 's24le'; fallbackReason?: 'encoder-slow' | 'encoder-delayed'; encodeMs?: number; /** Optional (seit I1): Server-Wanduhr (ms, Date.now-Basis) des Frames `startFrame`, aus dem Frame-Uhr-Anker des Mixers; fehlt bei älteren Servern. */ serverMs?: number; /** TODO 3.1: fehlende Samples je Quelle in diesem Block. */ missingByTrack?: Record<string, number>; /** TODO 3.5: kleinster Vorlauf-Rest je Quelle bei Ankunft im Mixer (Frames, gemessen). */ leadByTrack?: Record<string, number> }

/** I1: Server-Wanduhr eines Mixer-Frames aus dem festen Anker (Wanduhr bei Frame 0), nicht "jetzt beim Senden". */
export function backendMainFrameServerMs(anchorWallMs: number, frame: number, sampleRate: number): number {
  return anchorWallMs + frame * 1000 / sampleRate;
}

/**
 * TODO 3.1 Headroom: Eingangspakete mit Magic `BMA1` tragen PCM24 im Bereich ±1,0
 * (unverändert, bitgleich). `BMA2` trägt dieselben PCM24-Werte um
 * `BACKEND_MAIN_HEADROOM_SHIFT` Bit (Faktor 4 = −12,04 dB) verkleinert; der Server
 * schiebt sie zurück. Damit erreichen Übersteuerungen bis ±4,0 (+12,04 dBFS) den
 * Master. Der Sender wählt `BMA2` nur für Pakete mit mindestens einem Sample
 * außerhalb ±1,0; Pakete im Bereich bleiben `BMA1` und damit bitgleich.
 * Ältere Sender (nur `BMA1`) bleiben gültig.
 */
export const BACKEND_MAIN_HEADROOM_SHIFT = 2;
/** Größter Betrag, den `BMA2` transportiert (+12,04 dBFS). */
export const BACKEND_MAIN_HEADROOM_MAX = 1 << BACKEND_MAIN_HEADROOM_SHIFT;
/** Linksschub der PCM24-Werte je Magic; `undefined` = ungültiges Paket. */
export function backendMainInputShift(magic: string): number | undefined {
  if (magic === 'BMA1') return 0;
  if (magic === 'BMA2') return BACKEND_MAIN_HEADROOM_SHIFT;
  return undefined;
}

/** Stereo interleaved signed PCM24LE follows a fixed 16-byte header. */
export function encodeBackendMainInput(sequence: number, startFrame: number, pcm: Uint8Array, headroom = false): Uint8Array {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 0xffffffff || !Number.isSafeInteger(startFrame) || startFrame < 0 || startFrame > 0xffffffff || pcm.length === 0 || pcm.length % 6 !== 0) throw new Error('Invalid Main input');
  const packet = new Uint8Array(BACKEND_MAIN_HEADER_BYTES + pcm.length);
  packet.set([0x42, 0x4d, 0x41, headroom ? 0x32 : 0x31]);
  const view = new DataView(packet.buffer);
  view.setUint32(4, sequence, true); view.setUint32(8, startFrame, true); view.setUint32(12, pcm.length / 6, true);
  packet.set(pcm, BACKEND_MAIN_HEADER_BYTES);
  return packet;
}
