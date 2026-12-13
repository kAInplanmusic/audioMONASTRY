// @vitest-environment jsdom
/**
 * AudioSinkWarning (TODO 2.5 G7): prüft die echte Entscheidungslogik und das
 * Rendering der Komponente. Die frühere Fassung testete nur ihren eigenen Mock
 * und Textkonstanten gegen sich selbst.
 */
import { afterEach, describe, expect, it } from 'vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import {
  AudioSinkWarning,
  sinkWarningType,
  type SinkWarningSink,
} from '../src/components/AudioSinkWarning';

function sink(ctx: AudioContext | null, connected: boolean, id?: string): SinkWarningSink {
  return {
    getAudioContext: () => ctx,
    isConnected: connected,
    ...(id === undefined ? {} : { getId: () => id }),
  };
}

const ctxA = {} as AudioContext;
const ctxB = {} as AudioContext;

describe('sinkWarningType', () => {
  it('meldet nichts bei verbundenem Main ohne Vergleichs-Sink', () => {
    expect(sinkWarningType(sink(ctxA, true))).toBeNull();
  });

  it('meldet nichts, solange noch gar kein AudioContext existiert', () => {
    expect(sinkWarningType(sink(null, false))).toBeNull();
  });

  it('meldet „disconnected“, wenn der Context existiert, der Sink aber nicht verbunden ist', () => {
    expect(sinkWarningType(sink(ctxA, false))).toBe('disconnected');
  });

  it('meldet keinen Context-Konflikt, solange der Cue-Sink noch keinen Context hat', () => {
    expect(sinkWarningType(sink(ctxA, true), sink(null, false))).toBeNull();
  });

  it('meldet nichts bei gemeinsamem Context', () => {
    expect(sinkWarningType(sink(ctxA, true, 'a'), sink(ctxA, true, 'a'))).toBeNull();
  });

  it('meldet „clockDrift“ bei verschiedenen Contexts mit verschiedener sinkId', () => {
    expect(sinkWarningType(sink(ctxA, true, 'a'), sink(ctxB, true, 'b'))).toBe('clockDrift');
  });

  it('meldet „contextMismatch“ bei verschiedenen Contexts ohne unterscheidbare sinkId', () => {
    expect(sinkWarningType(sink(ctxA, true), sink(ctxB, true))).toBe('contextMismatch');
    expect(sinkWarningType(sink(ctxA, true, 'x'), sink(ctxB, true, 'x'))).toBe('contextMismatch');
  });

  it('unterdrückt den Main/Cue-Vergleich mit showClockDriftWarning=false', () => {
    expect(sinkWarningType(sink(ctxA, true, 'a'), sink(ctxB, true, 'b'), false)).toBeNull();
  });
});

describe('<AudioSinkWarning>', () => {
  afterEach(cleanup);

  it('rendert nichts ohne Warnung', () => {
    const { container } = render(React.createElement(AudioSinkWarning, { sink: sink(ctxA, true) }));
    expect(container.firstChild).toBeNull();
  });

  it('zeigt die Taktdrift-Warnung bei zwei Ausgabegeräten', () => {
    render(React.createElement(AudioSinkWarning, { sink: sink(ctxA, true, 'a'), secondarySink: sink(ctxB, true, 'b') }));
    expect(screen.getByRole('alert').textContent).toContain('Ausgabegeräte-Instabilität');
  });

  it('zeigt den Kontexttext bei getrenntem Sink', () => {
    render(React.createElement(AudioSinkWarning, { sink: sink(ctxA, false), context: 'Audio-Context nicht gestartet' }));
    expect(screen.getByRole('alert').textContent).toContain('Audio-Context nicht gestartet');
  });

  it('visible=false unterdrückt eine vorhandene Warnung', () => {
    const { container } = render(React.createElement(AudioSinkWarning, { sink: sink(ctxA, false), visible: false }));
    expect(container.firstChild).toBeNull();
  });
});
