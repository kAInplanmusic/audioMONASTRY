import { describe, expect, it } from 'vitest';
import { capabilityNotices, detectCapabilities, type CapabilityGlobals } from '../src/core/platform/capabilities';

function chromiumLike(): CapabilityGlobals {
  class Ctx {}
  Object.assign(Ctx.prototype, { audioWorklet: {}, setSinkId: () => undefined });
  return {
    AudioWorkletNode: function AudioWorkletNode() {},
    AudioContext: Ctx,
    SharedArrayBuffer: function SharedArrayBuffer() {},
    crossOriginIsolated: true,
    navigator: { requestMIDIAccess: () => undefined },
    OffscreenCanvas: function OffscreenCanvas() {},
  };
}

describe('detectCapabilities', () => {
  it('meldet bei vollständigem Browser keine Hinweise', () => {
    const r = detectCapabilities(chromiumLike());
    expect(r).toEqual({ audioWorklet: true, sharedArrayBuffer: true, webMidi: true, setSinkId: true, offscreenCanvas: true });
    expect(capabilityNotices(r)).toEqual([]);
  });

  it('erkennt fehlendes WebMIDI und Ausgabegerätewahl (WebKit-artig)', () => {
    class Ctx {}
    Object.assign(Ctx.prototype, { audioWorklet: {} });
    const g = { ...chromiumLike(), AudioContext: Ctx, navigator: {} };
    const n = capabilityNotices(detectCapabilities(g));
    expect(n.map((x) => x.id)).toEqual(['webMidi', 'setSinkId']);
    expect(n[0].message).toBe('Kein WebMIDI in diesem Browser – MIDI-Controller nicht nutzbar; Chrome/Edge verwenden');
  });

  it('setSinkId über HTMLMediaElement genügt', () => {
    class Ctx {}
    Object.assign(Ctx.prototype, { audioWorklet: {} });
    class Media {}
    Object.assign(Media.prototype, { setSinkId: () => undefined });
    expect(detectCapabilities({ ...chromiumLike(), AudioContext: Ctx, HTMLMediaElement: Media }).setSinkId).toBe(true);
  });

  it('SharedArrayBuffer ohne crossOriginIsolated zählt als fehlend', () => {
    const r = detectCapabilities({ ...chromiumLike(), crossOriginIsolated: false });
    expect(r.sharedArrayBuffer).toBe(false);
    expect(capabilityNotices(r).map((x) => x.id)).toEqual(['sharedArrayBuffer']);
  });

  it('leere Globals: alle fünf Hinweise in fester Reihenfolge', () => {
    expect(capabilityNotices(detectCapabilities({})).map((x) => x.id))
      .toEqual(['audioWorklet', 'sharedArrayBuffer', 'webMidi', 'setSinkId', 'offscreenCanvas']);
  });
});
