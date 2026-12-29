// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/core/audio/compat/nativeAudioKit', () => {
  class MockNode {
    volume = { value: 0, rampTo: () => {} };
    pan = { value: 0, setTargetAtTime: vi.fn() };
    frequency = { value: 440 };
    gain = { value: 0, rampTo: () => {} };
    Q = { value: 0 };
    connect() { return this; }
    disconnect() { return this; }
    chain() { return this; }
    start() { return this; }
    stop() { return this; }
    dispose() { return this; }
    set() { return this; }
    triggerAttackRelease() {}
    toDestination() { return this; }
  }
  return {
    Volume: MockNode,
    Gain: MockNode,
    Filter: MockNode,
    Oscillator: MockNode,
    Analyser: MockNode,
    Player: MockNode,
    Noise: MockNode,
    AmplitudeEnvelope: MockNode,
    MembraneSynth: MockNode,
    MetalSynth: MockNode,
    NoiseSynth: MockNode,
    MonoSynth: MockNode,
    Synth: MockNode,
    Panner: MockNode,
    FeedbackDelay: MockNode,
    Delay: MockNode,
    Compressor: MockNode,
    MultibandCompressor: MockNode,
    Limiter: MockNode,
    Frequency: vi.fn(() => ({ toFrequency: () => 440 })),
    Transport: {
      bpm: { value: 120 },
      start: vi.fn(),
      stop: vi.fn(),
      scheduleRepeat: vi.fn(),
      cancel: vi.fn(),
      position: '0:0:0',
    },
    context: { currentTime: 0, destination: {} },
    start: vi.fn(async () => {}),
    now: vi.fn(() => 0),
  };
});

import { audioEngine } from '../src/utils/audioEngine';

describe('audioEngine (jsdom, Tone gemockt)', () => {
  it('listet Drum-Kits und Spatial-Setups', () => {
    expect(audioEngine.listDrumKits().length).toBeGreaterThan(0);
    expect(audioEngine.getSpatialSetups().length).toBeGreaterThan(0);
    expect(audioEngine.getActiveDrumKitId()).toBeTruthy();
  });

  it('setStepCount / setStep / setPattern arbeiten deterministisch', () => {
    audioEngine.setStepCount(32);
    expect(audioEngine.stepCount).toBe(32);
    audioEngine.setStep('channel1', 0, true);
    audioEngine.setPattern('channel2', Array(32).fill(true));
    audioEngine.setStepCount(16);
    expect(audioEngine.stepCount).toBe(16);
    audioEngine.setStep('channel1', 0, false);
  });

  it('addStepListener unterstützt mehrere Step-Subscriber (kein Single-Slot)', () => {
    const seen: number[] = [];
    const off1 = audioEngine.addStepListener((s) => seen.push(s));
    const off2 = audioEngine.addStepListener((s) => seen.push(s * 10));
    const legacy = vi.fn();
    const prev = audioEngine.onStepUpdate;
    audioEngine.onStepUpdate = legacy;

    const emitter = audioEngine as unknown as { emitStep: (step: number) => void };
    emitter.emitStep(4);
    expect(seen).toEqual([4, 40]);
    expect(legacy).toHaveBeenCalledWith(4);

    off1();
    seen.length = 0;
    emitter.emitStep(5);
    expect(seen).toEqual([50]);

    off2();
    audioEngine.onStepUpdate = prev;
  });

  it('previewSynthesizedSample wirft nicht bei ungültigen Parametern', () => {
    expect(() => audioEngine.previewSynthesizedSample({ frequency: 440, decay: 0.2 })).not.toThrow();
    expect(() => audioEngine.previewSynthesizedSample({})).not.toThrow();
  });

  it('EQ/Master/Kanal-Gain klemmen NaN/Inf (F6-Fix)', () => {
    expect(() => audioEngine.setChannelEQ('channel1', 'mid', NaN)).not.toThrow();
    expect(() => audioEngine.setChannelEQ('channel1', 'high', Infinity)).not.toThrow();
    expect(() => audioEngine.setMasterVolume(NaN)).not.toThrow();
    expect(() => audioEngine.setChannelGain('channel1', NaN)).not.toThrow();
  });

  it('Spatial-Setup/Mode lassen sich setzen und lesen', () => {
    audioEngine.setSpatialSetup('10.0');
    expect(audioEngine.getSpatialSetupId()).toBe('10.0');
    audioEngine.setSpatialSetup('kaputt');
    expect(audioEngine.getSpatialSetupId()).toBe('10.0');
    audioEngine.setSpatialMode('SEPARATION');
    expect(audioEngine.getSpatialMode()).toBe('SEPARATION');
    audioEngine.setSpatialMode('ON_TOP');
  });

  it('importGraphState lehnt ungültige States ab', () => {
    expect(audioEngine.importGraphState(null as never)).toBe(false);
    expect(audioEngine.importGraphState({ version: 2 } as never)).toBe(false);
  });

  it('Phase 6: V2-Session-State export/import round-trip (Engine)', () => {
    const state = audioEngine.exportV2SessionState('session-test', 'user-a');
    expect(state.sessionId).toBe('session-test');
    expect(state.version).toBe(1);
    expect(state.updatedBy).toBe('user-a');

    const serialized = JSON.parse(JSON.stringify(state));
    expect(audioEngine.importV2SessionState(serialized)).toBe(true);
    expect(audioEngine.importV2SessionState({ kaputt: true })).toBe(false);
  });

  it('V2-Graph-Pfad: Referenz-Worklets sind registriert', () => {
    const ids = audioEngine.listWorkletProcessors();
    // it-synth is now integrated into V2SinkEngine (RT-AUDIT-P0-006)
    expect(ids).toEqual(expect.arrayContaining(['eq3', 'mastering']));
  });

  it('V2-Transport läuft über den AudioGraph (play/stop/trigger)', async () => {
    await audioEngine.playV2();
    expect(audioEngine.graphTransportState.playing).toBe(true);

    const out = audioEngine.triggerEventV2('channel1', 0.8);
    expect(out).not.toBeNull();
    expect(out![0]).toHaveLength(128);
    expect(audioEngine.lastGraphOutput).toBe(out);

    audioEngine.stopV2();
    expect(audioEngine.graphTransportState.playing).toBe(false);
  });

  it('Live-Worklet-Verdrahtung ist in Node/jsdom ein sicherer No-Op', () => {
    expect(audioEngine.connectLiveWorkletChain()).toBe(false);
  });

  it('Phase 3: ingestAudioSources legt AudioObjects in der SpatialScene ab', () => {
    audioEngine.ingestAudioSources([
      { id: 'src-track', name: 'Track', kind: 'track', position: { x: -0.4, y: 0, z: 0 } },
    ]);
    expect(audioEngine.spatialSceneV2.getAudioObject('src-track')?.position.x).toBe(-0.4);
  });
});

/**
 * Klänge der Quell-Plugins bis zum hörbaren Ausgang. Ersetzt den „Signalfluss-Spion“ (P1-2): der
 * zählte nur Kanten der Tone-Attrappe – die einzigen stammten vom stummen Vorhör-Synth, dessen
 * `connect()` in `nativeAudioKit` nichts verbindet.
 */
describe('Klänge erreichen den V2-Sink', () => {
  type Internals = {
    v2LiveSink: { playOneShot: (...a: unknown[]) => boolean };
    connectV2LiveOutput: () => Promise<boolean>;
    getMusicBuffer: (url: string) => Promise<{ get: () => unknown }>;
    titleTracks: Set<string>;
  };
  const engine = audioEngine as unknown as Internals;
  const flush = () => new Promise((r) => setTimeout(r, 0));

  async function played(run: () => unknown): Promise<{ bus: string; id: string; samples: Float32Array; velocity: number }[]> {
    const connect = vi.spyOn(engine, 'connectV2LiveOutput').mockResolvedValue(true);
    const out: { bus: string; id: string; samples: Float32Array; velocity: number }[] = [];
    const shot = vi.spyOn(engine.v2LiveSink, 'playOneShot').mockImplementation((bus, id, data, _rate, velocity) => {
      out.push({ bus: bus as string, id: id as string, samples: (data as () => Float32Array)(), velocity: velocity as number });
      return true;
    });
    try { await run(); await flush(); } finally { connect.mockRestore(); shot.mockRestore(); }
    return out;
  }
  const peak = (s: Float32Array) => s.reduce((m, v) => Math.max(m, Math.abs(v)), 0);

  it('Vorhör-Ton mit Zielbus: hörbar auf genau diesem Bus, nur mit Berechtigung', async () => {
    const play = () => audioEngine.previewSynthesizedSample({ frequency: 261.63, decay: 0.35, oscillatorType: 'square' }, 'channel4');
    audioEngine.setMainHolderActive(false);
    expect(await played(play)).toEqual([]);
    audioEngine.setBackendMainSourceAuthority('channel4', true);
    try {
      const [shot, ...rest] = await played(play);
      expect(rest).toEqual([]);
      expect(shot.bus).toBe('channel4');
      expect(peak(shot.samples)).toBeGreaterThan(0.5);
      // Ein Bibliothekstitel auf dem Bus hat Vorrang.
      engine.titleTracks.add('channel4');
      expect(await played(play)).toEqual([]);
    } finally {
      engine.titleTracks.delete('channel4');
      audioEngine.setBackendMainSourceAuthority('channel4', false);
    }
  });

  it('Vorhör-Ton ohne Zielbus: private Hörprobe, nie auf der eigenen Quelle im Hauptmix', async () => {
    audioEngine.setMainHolderActive(false);
    audioEngine.setBackendMainSourceAuthority('channel8', true);
    try {
      const [shot] = await played(() => audioEngine.previewSynthesizedSample({ frequency: 440, decay: 0.2 }));
      expect(shot.bus).not.toBe('channel8');
      expect(shot.bus).toBe(audioEngine.getPreviewTrack());
      expect(peak(shot.samples)).toBeGreaterThan(0.5);
    } finally {
      audioEngine.stopPreview();
      audioEngine.setBackendMainSourceAuthority('channel8', false);
    }
  });

  it('Pad-Klang: Bus des Plugins, Anschlagstärke und beide Kanäle kommen an', async () => {
    const stereo = [Float32Array.of(1, 0, 0.5), Float32Array.of(0, 1, 0.5)];
    const buffer = vi.spyOn(engine, 'getMusicBuffer').mockResolvedValue({ get: () => ({ numberOfChannels: 2, sampleRate: 44100, getChannelData: (c: number) => stereo[c] }) });
    audioEngine.setMainHolderActive(false);
    const play = () => audioEngine.playPadSample('channel4', 'blob:pad', 0.4);
    expect(await played(play)).toEqual([]);
    audioEngine.setBackendMainSourceAuthority('channel4', true);
    try {
      const [shot] = await played(play);
      expect(shot).toMatchObject({ bus: 'channel4', velocity: 0.4 });
      expect([...shot.samples]).toEqual([0.5, 0.5, 0.5]);
      expect([...stereo[0]]).toEqual([1, 0, 0.5]);
    } finally {
      audioEngine.setBackendMainSourceAuthority('channel4', false);
      buffer.mockRestore();
    }
  });

  it('Synth-Note geht an den Klangerzeuger des syntisamplerMONK, nie an instruMONK', async () => {
    const sink = (audioEngine as unknown as { v2LiveSink: Record<'postSynti' | 'connect', (...a: unknown[]) => unknown> & { isConnected: boolean } }).v2LiveSink;
    const posted: { kind: string; note?: number; velocity?: number; gate?: number }[] = [];
    const post = vi.spyOn(sink, 'postSynti').mockImplementation((message) => { posted.push(message as typeof posted[number]); return true; });
    const connected = vi.spyOn(sink, 'isConnected', 'get').mockReturnValue(true);
    const instru = vi.spyOn(sink as unknown as { itNoteOn: (...a: unknown[]) => unknown }, 'itNoteOn');
    const connect = vi.spyOn(audioEngine, 'connectV2LiveOutput').mockResolvedValue(true);
    audioEngine.setBackendMainSourceAuthority('channel4', true);
    try {
      audioEngine.noteOnWorklet(440, 0.7);
      await vi.waitFor(() => expect(posted.some((p) => p.kind === 'note')).toBe(true));
      // Selbst lösende Note: sie kann nicht hängen bleiben.
      expect(posted.find((p) => p.kind === 'note')).toMatchObject({ note: 69, velocity: 0.7, gate: expect.any(Number) });
      expect(instru).not.toHaveBeenCalled();
      // Ohne Recht am Kanal bleibt es still.
      posted.length = 0;
      audioEngine.setBackendMainSourceAuthority('channel4', false);
      audioEngine.setMainHolderActive(false);
      audioEngine.noteOnWorklet(440, 0.7);
      await Promise.resolve();
      expect(posted.filter((p) => p.kind === 'note')).toEqual([]);
    } finally {
      audioEngine.setBackendMainSourceAuthority('channel4', false);
      audioEngine.setMainHolderActive(true);
      for (const spy of [post, connected, instru, connect]) spy.mockRestore();
    }
  });
});

/**
 * AUDIT-AUDIO-006 — Regression gegen einen stillen Erfolg.
 *
 * `createMasterStreamDestination()` fiel früher auf `this.masterVolume ?? …`
 * zurück. `masterVolume` ist eine Zustands-Fassade aus `nativeAudioKit`, deren
 * `connect()` nur `return this` ist — der Aufrufer bekam also eine gültige
 * MediaStream-Destination, der Stream blieb aber stumm. Dieser Test hält fest:
 * ohne verbundenen V2-Sink gibt es KEINE Destination (Nicht-Zustand statt Fake).
 */
describe('audioEngine · Master-Stream meldet Nicht-Zustand (AUDIT-AUDIO-006)', () => {
  type EngineInternals = {
    ctx: { createMediaStreamDestination: () => { connect: () => void; disconnect: () => void } } | null;
    v2LiveSink: { isConnected: boolean; connectExtra: (dest: unknown) => boolean };
  };

  function internals(): EngineInternals {
    return audioEngine as unknown as EngineInternals;
  }

  it('liefert null statt einer stummen Fake-Destination, wenn der V2-Sink nicht verbunden ist', () => {
    const engine = internals();
    const previousCtx = engine.ctx;
    try {
      let streamDestinationsCreated = 0;
      engine.ctx = {
        createMediaStreamDestination: () => {
          streamDestinationsCreated += 1;
          return { connect: () => {}, disconnect: () => {} };
        },
      };
      // `isConnected` ist ein Getter – auf der Instanz gezielt auf false zwingen.
      Object.defineProperty(engine.v2LiveSink, 'isConnected', { value: false, configurable: true });

      const dest = audioEngine.createMasterStreamDestination();

      expect(dest).toBeNull();
      expect(streamDestinationsCreated).toBe(1);
    } finally {
      engine.ctx = previousCtx;
      delete (engine.v2LiveSink as { isConnected?: unknown }).isConnected;
    }
  });

  it('trennt eine Destination ohne No-Op-Tap ohne Fehler', () => {
    const fake = { connect: () => {}, disconnect: () => {} } as unknown as MediaStreamAudioDestinationNode;
    expect(() => audioEngine.disconnectMasterStreamDestination(fake)).not.toThrow();
  });
});
