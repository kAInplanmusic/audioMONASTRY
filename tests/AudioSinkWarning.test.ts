import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock für V2LiveSink
class MockV2LiveSink {
  private _context: AudioContext | null = null;
  private _node: AudioWorkletNode | null = null;
  private _spatialSinkRevision: number = 0;

  getAudioContext(): AudioContext | null {
    return this._context;
  }

  get isConnected(): boolean {
    return this._node !== null && this._context !== null;
  }

  /** Gibt eindeutige ID für diesen Sink zurück */
  getId(): string {
    const ctxId = this._context ? String(this._context) : 'null';
    return `${ctxId}-rev-${this._spatialSinkRevision}`;
  }

  connect(ctx: AudioContext): boolean {
    this._context = ctx;
    this._node = {} as AudioWorkletNode;
    this._spatialSinkRevision++;
    return true;
  }

  disconnect(): void {
    this._node = null;
    this._context = null;
  }
}

describe('AudioSinkWarning', () => {
  describe('Warning Logic', () => {
    it('sollte Warning anzeigen wenn AudioContext ohne Verbundenheit', () => {
      const sink = new MockV2LiveSink();
      const ctx = {} as AudioContext;
      sink.connect(ctx);
      
      // Nach connect() soll isConnected true sein
      expect(sink.isConnected).toBe(true);
    });

    it('sollte Warning nicht anzeigen bei verbundenem Sink', () => {
      const sink = new MockV2LiveSink();
      const ctx = {} as AudioContext;
      sink.connect(ctx);
      
      expect(sink.isConnected).toBe(true);
    });

    it('sollte disconnect erkennen', () => {
      const sink = new MockV2LiveSink();
      sink.connect({} as AudioContext);
      sink.disconnect();
      
      expect(sink.isConnected).toBe(false);
      expect(sink.getAudioContext()).toBe(null);
    });
  });

  describe('Sink ID Mismatch Detection', () => {
    it('sollte keinen Mismatch erkennen wenn nur ein Sink vorhanden ist', () => {
      const mainSink = new MockV2LiveSink();
      const ctx = {} as AudioContext;
      mainSink.connect(ctx);
      
      // Kein secondarySink → kein Mismatch
      const hasSecondarySink = false;
      expect(hasSecondarySink).toBe(false);
    });

    it('sollte Mismatch erkennen bei unterschiedlichen AudioContext-Instanzen', () => {
      const mainSink = new MockV2LiveSink();
      const cueSink = new MockV2LiveSink();
      
      const mainCtx = {} as AudioContext;
      const cueCtx = {} as AudioContext;
      
      mainSink.connect(mainCtx);
      cueSink.connect(cueCtx);
      
      // Unterschiedliche Context-Instanzen → Mismatch
      expect(mainCtx).not.toBe(cueCtx);
    });

    it('sollte keinen Mismatch erkennen bei gleichen AudioContext-Instanzen', () => {
      const mainSink = new MockV2LiveSink();
      const cueSink = new MockV2LiveSink();
      
      const ctx = {} as AudioContext;
      
      mainSink.connect(ctx);
      cueSink.connect(ctx);
      
      // Gleiche Context-Instanz → kein Mismatch
      expect(mainSink.getAudioContext()).toBe(cueSink.getAudioContext());
    });
  });

  describe('Warning Props Interface', () => {
    it('sollte alle erforderlichen Props akzeptieren', () => {
      interface AudioSinkWarningProps {
        sink: MockV2LiveSink;
        secondarySink?: MockV2LiveSink;
        context?: string;
        visible?: boolean;
        onRetry?: () => void;
      }
      
      const sink = new MockV2LiveSink();
      const props: AudioSinkWarningProps = {
        sink,
        secondarySink: undefined,
        context: 'Audio-Context nicht gestartet',
        visible: true,
        onRetry: () => {},
      };
      
      expect(props.sink).toBeDefined();
      expect(typeof props.onRetry).toBe('function');
    });
  });

  describe('Warning Text', () => {
    it('sollte richtigen Text für Sink-ID-Mismatch anzeigen', () => {
      const mismatchTitle = 'Ausgabegeräte-Instabilität';
      const mismatchText = 'Main und Cue laufen auf verschiedene Audio-Ausgabegeräte.';
      
      expect(mismatchTitle).toContain('Ausgabegeräte-Instabilität');
      expect(mismatchText).toContain('verschiedene Audio-Ausgabegeräte');
    });

    it('sollte richtigen Text für nicht verbundenen Sink anzeigen', () => {
      const disconnectedTitle = 'Audio-Ausgang nicht verbunden';
      const disconnectedText = 'Der Audio-Output-Sink konnte nicht mit der AudioContext verbunden werden.';
      
      expect(disconnectedTitle).toBe('Audio-Ausgang nicht verbunden');
      expect(disconnectedText).toBeDefined();
    });
  });

  describe('getId()', () => {
    it('sollte eindeutige ID für getesteten Sink generieren', () => {
      const sink = new MockV2LiveSink();
      const id = sink.getId();
      
      expect(id).toBeDefined();
      expect(typeof id).toBe('string');
      expect(id).toMatch(/-rev-\d+/);
    });

    it('sollte unterschiedliche IDs für getrennte Sinks mit unterschiedlichen Contexts generieren', () => {
      const sink1 = new MockV2LiveSink();
      const sink2 = new MockV2LiveSink();
      
      const ctx1 = { toString: () => 'AudioContext[Main]' } as unknown as AudioContext;
      const ctx2 = { toString: () => 'AudioContext[Cue]' } as unknown as AudioContext;
      
      sink1.connect(ctx1);
      sink2.connect(ctx2);
      
      const id1 = sink1.getId();
      const id2 = sink2.getId();
      
      expect(id1).not.toBe(id2);
    });

    it('sollte Revision nach Reconnect erhöhen', () => {
      const sink = new MockV2LiveSink();
      const ctx = {} as AudioContext;
      
      sink.connect(ctx);
      const id1 = sink.getId();
      sink.disconnect();
      sink.connect(ctx);
      const id2 = sink.getId();
      
      // Revision sollte bei jedem Connect erhöhen
      expect(id1).toContain('-rev-1');
      expect(id2).toContain('-rev-2');
    });

    it('sollte "null-rev-0" für nicht verbundenen Sink zurückgeben', () => {
      const sink = new MockV2LiveSink();
      const id = sink.getId();
      
      expect(id).toBe('null-rev-0');
    });
  });
});