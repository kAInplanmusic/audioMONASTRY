/** Backend Main wire protocol. BMA1/BMA2 are the legacy 32-bit frame formats; BMA3/BMA4 extend startFrame to 64 bits. All integer fields are little endian. */
export const BACKEND_MAIN_PATH = '/api/main-audio';
export const BACKEND_MAIN_LEGACY_HEADER_BYTES = 16;
export const BACKEND_MAIN_HEADER_BYTES = 20;
export const BACKEND_MAIN_RATES = [48000, 96000, 192000] as const;
export type BackendMainRate = typeof BACKEND_MAIN_RATES[number];
export type BackendMainRole = 'contributor' | 'pa' | 'monitor';
export interface BackendMainReady { type: 'ready'; sampleRate: BackendMainRate; channels: 2; format: 's24le'; frame: number }
export interface BackendMainChunk { type: 'chunk'; sequence: number; startFrame: number; frames: number; sampleRate: BackendMainRate; format: 'flac' | 's24le'; fallbackReason?: 'encoder-slow' | 'encoder-delayed'; encodeMs?: number; /** Optional (seit I1): Server-Wanduhr (ms, Date.now-Basis) des Frames `startFrame`, aus dem Frame-Uhr-Anker des Mixers; fehlt bei älteren Servern. */ serverMs?: number; /** TODO 3.1: fehlende Samples je Quelle in diesem Block. */ missingByTrack?: Record<string, number>; /** TODO 3.5: kleinster Vorlauf-Rest je Quelle bei Ankunft im Mixer (Frames, gemessen). */ leadByTrack?: Record<string, number> }

/** I1: Server-Wanduhr eines Mixer-Frames aus dem festen Anker (Wanduhr bei Frame 0), nicht "jetzt beim Senden". */
export function backendMainFrameServerMs(anchorWallMs: number, frame: number, sampleRate: number): number {
  return anchorWallMs + frame * 1000 / sampleRate;
}

/** Größter Nachführschritt des Ankers: 1 % der seit dem letzten Block vergangenen Audiozeit. */
const ANCHOR_MAX_SLEW = 0.01;
/** Date.now() löst nur 1 ms auf: kleinere Abweichungen sind Messrauschen und lassen den Anker stehen. */
const ANCHOR_DEADBAND_MS = 2;

/**
 * Führt den Wanduhr-Anker der Frame-Uhr nach. Die Frame-Uhr läuft monoton (hrtime), clock-pong
 * nutzt Date.now(): nach einer NTP-Korrektur oder über lange Sessions liefen beide auseinander.
 * Der Schritt ist auf 1 % begrenzt, damit `serverMs` stetig wächst und nie zurückspringt.
 */
export function followBackendMainAnchor(anchorWallMs: number, wallNowMs: number, elapsedMs: number, blockMs: number): number {
  const error = wallNowMs - elapsedMs - anchorWallMs;
  if (!Number.isFinite(error) || Math.abs(error) <= ANCHOR_DEADBAND_MS) return anchorWallMs;
  const max = blockMs * ANCHOR_MAX_SLEW;
  return anchorWallMs + Math.max(-max, Math.min(max, error));
}

/** TODO 3.1 Headroom. BMA2/BMA4 carry PCM24 values shifted down by two bits. */
export const BACKEND_MAIN_HEADROOM_SHIFT = 2;
export const BACKEND_MAIN_HEADROOM_MAX = 1 << BACKEND_MAIN_HEADROOM_SHIFT;
export function backendMainInputShift(magic: string): number | undefined {
  if (magic === 'BMA1' || magic === 'BMA3') return 0;
  if (magic === 'BMA2' || magic === 'BMA4') return BACKEND_MAIN_HEADROOM_SHIFT;
  return undefined;
}

export function backendMainInputHeaderBytes(magic: string): number | undefined {
  if (magic === 'BMA1' || magic === 'BMA2') return BACKEND_MAIN_LEGACY_HEADER_BYTES;
  if (magic === 'BMA3' || magic === 'BMA4') return BACKEND_MAIN_HEADER_BYTES;
  return undefined;
}

export interface DecodedBackendMainInput {
  sequence: number;
  startFrame: number;
  pcm: Uint8Array;
  shift: number;
}

/** Decode both the legacy 32-bit header and the 64-bit production header. */
export function decodeBackendMainInput(packet: Uint8Array): DecodedBackendMainInput | undefined {
  if (packet.byteLength < 4) return undefined;
  const magic = String.fromCharCode(packet[0], packet[1], packet[2], packet[3]);
  const headerBytes = backendMainInputHeaderBytes(magic);
  const shift = backendMainInputShift(magic);
  if (headerBytes === undefined || shift === undefined || packet.byteLength < headerBytes) return undefined;
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const sequence = view.getUint32(4, true);
  const startFrame = headerBytes === BACKEND_MAIN_HEADER_BYTES
    ? Number(view.getBigUint64(8, true))
    : view.getUint32(8, true);
  const frames = view.getUint32(headerBytes - 4, true);
  if (!Number.isSafeInteger(startFrame) || frames < 1 || packet.byteLength !== headerBytes + frames * 6) return undefined;
  return { sequence, startFrame, pcm: packet.subarray(headerBytes), shift };
}

/**
 * Encode the legacy header until its 32-bit frame field is exhausted, then switch
 * to the 64-bit format. Existing servers remain compatible for ordinary sessions;
 * updated servers accept both formats and can run indefinitely within JS safe integers.
 */
export function encodeBackendMainInput(sequence: number, startFrame: number, pcm: Uint8Array, headroom = false): Uint8Array {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 0xffffffff || !Number.isSafeInteger(startFrame) || startFrame < 0 || pcm.length === 0 || pcm.length % 6 !== 0) throw new Error('Invalid Main input');
  const legacy = startFrame <= 0xffffffff;
  const headerBytes = legacy ? BACKEND_MAIN_LEGACY_HEADER_BYTES : BACKEND_MAIN_HEADER_BYTES;
  const magic = legacy ? (headroom ? 'BMA2' : 'BMA1') : (headroom ? 'BMA4' : 'BMA3');
  const packet = new Uint8Array(headerBytes + pcm.length);
  packet.set([...magic].map(char => char.charCodeAt(0)));
  const view = new DataView(packet.buffer);
  view.setUint32(4, sequence, true);
  if (legacy) {
    view.setUint32(8, startFrame, true);
    view.setUint32(12, pcm.length / 6, true);
  } else {
    view.setBigUint64(8, BigInt(startFrame), true);
    view.setUint32(16, pcm.length / 6, true);
  }
  packet.set(pcm, headerBytes);
  return packet;
}
