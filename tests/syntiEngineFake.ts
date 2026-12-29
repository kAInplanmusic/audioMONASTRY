/**
 * Ersatz für `audioEngine` in Oberflächentests des syntisamplerMONK: echter
 * SyntiHost, echter Klangerzeuger (`SyntiBank`), nur ohne AudioContext. Was die
 * Oberfläche tut, lässt sich damit am Klang messen.
 */
import { vi } from 'vitest';
import { SyntiHost, type DecodedSample } from '../src/audio/syntiHost';
import { SyntiBank, type SyntiMessage } from '../src/core/instrument/synti/syntiBank';
import type { CaptureResult } from '../src/core/capture/captureSession';

export const SR = 48000;
/** Klang je URL; unbekannte URLs sind nicht ladbar. */
export const sounds = new Map<string, Float32Array>();
export const posted: SyntiMessage[] = [];
export const rights = { canPlay: true };
let bank = new SyntiBank(SR, 128);

const host = () => new SyntiHost({
  post: (m) => { posted.push(m); bank.handle(m); return true; },
  connect: async () => true,
  isConnected: () => true,
  canPlay: () => rights.canPlay,
  decode: async (url): Promise<DecodedSample | null> => {
    const x = sounds.get(url);
    return x ? { left: x.slice(), right: null, sampleRate: SR } : null;
  },
});

export const engine = {
  synti: host(),
  captureNow: vi.fn(async (_signature?: unknown): Promise<CaptureResult | null> => null),
};

export function resetEngine(): void {
  bank = new SyntiBank(SR, 128);
  engine.synti = host();
  posted.length = 0;
  sounds.clear();
  rights.canPlay = true;
  engine.captureNow.mockReset();
}

export const ofKind = <K extends SyntiMessage['kind']>(kind: K) => posted.filter((m): m is Extract<SyntiMessage, { kind: K }> => m.kind === kind);

/** Rechnet weiter; `steps` = Schritte des Musters mit 6000 Samples Abstand (120 BPM) auslösen. */
export function renderOut(seconds: number, opts: { from?: number; steps?: number } = {}): Float32Array {
  const blocks = Math.ceil((seconds * SR) / 128), out = new Float32Array(blocks * 128);
  for (let b = 0; b < blocks; b++) {
    if (opts.steps !== undefined) {
      for (let s = 0; s < opts.steps; s++) {
        const at = s * 6000 - b * 128;
        if (at >= 0 && at < 128) bank.step((opts.from ?? 0) + s, at, 6000);
      }
    }
    if (bank.render(128)) out.set(bank.left, b * 128);
  }
  return out;
}
export const tone = (hz: number, seconds: number, amp = 0.5): Float32Array =>
  new Float32Array(Math.round(SR * seconds)).map((_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));
export const level = (x: Float32Array, from = 0, to = x.length): number => {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, to - from));
};
/** Grundton über Nulldurchgänge (reine Töne). */
export function pitchOf(x: Float32Array, from: number, to: number): number {
  let n = 0, first = -1, last = -1;
  for (let i = from + 1; i < to; i++) if (x[i - 1] < 0 && x[i] >= 0) { n++; if (first < 0) first = i; last = i; }
  return n < 2 ? 0 : ((n - 1) * SR) / (last - first);
}
