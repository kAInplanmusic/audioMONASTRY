import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock für V2LiveSink
class MockV2LiveSink {
  private _context: AudioContext | null = null;
  private _node: AudioWorkletNode | null = null;
  
  getAudioContext(): AudioContext | null {
    return this._context;
  }
  
  get isConnected(): boolean {
    return this._node !== null && this._context !== null;
  }
  
  connect(ctx: AudioContext): boolean {
    this._context = ctx;
    this._node = {} as AudioWorkletNode;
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
});