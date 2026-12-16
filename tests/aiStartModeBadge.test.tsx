// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiStartModeBadge, startModeLabel } from '../src/components/AiStartModeBadge';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('AiStartModeBadge (S2-U)', () => {
  it('Beschriftung je Startmodus', () => {
    expect(startModeLabel({ startMode: 'ai-simulation' })).toBe('KI: SIMULATION');
    expect(startModeLabel({ startMode: 'ai-on', aiOnVerified: true })).toBe('KI: AN (GEPRÜFT)');
    expect(startModeLabel({ startMode: 'ai-on', aiOnVerified: false })).toBe('KI: AN GESPERRT');
    expect(startModeLabel({ startMode: null })).toBe('KI: KEIN STARTMODUS');
  });

  it('zeigt startMode und Meldung aus GET /api/ai/mode, ohne Schalter', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ startMode: { startMode: 'ai-on', aiOnVerified: false, message: 'AI on gesperrt: Guthaben 1.00 $' } })));
    vi.stubGlobal('fetch', fetchMock);
    render(<AiStartModeBadge />);
    await waitFor(() => expect(screen.getByTestId('ai-start-mode').textContent).toBe('KI: AN GESPERRT'));
    expect(screen.getByTestId('ai-start-mode').getAttribute('title')).toMatch(/Guthaben/);
    expect(fetchMock).toHaveBeenCalledWith('/api/ai/mode');
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});
