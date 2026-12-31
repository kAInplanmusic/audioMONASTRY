// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FleetPower } from '../src/components/FleetPower';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const view = (extra = {}) => ({ phase: 'off', action: null, ready: 0, total: 0, message: '', creditUsd: 8.24, maxEurPerHour: 10, ...extra });

describe('FleetPower', () => {
  it('mietet erst nach der Rückfrage mit Preis und Guthaben', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => new Response(JSON.stringify(init ? view({ phase: 'requested', action: 'start' }) : view())));
    vi.stubGlobal('fetch', fetchMock);
    render(<FleetPower mainHolder />);
    fireEvent.click(await screen.findByRole('button', { name: /KI-Karten: aus.*Starten/ }));
    expect(screen.getByText(/8,24 \$/).textContent).toMatch(/nie mehr als 10 €/);
    expect(fetchMock.mock.calls.every(([, init]) => !init)).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Ja, mieten' }));
    await screen.findByText(/Start angefordert/);
    expect(fetchMock.mock.calls.at(-1)?.[1]?.body).toBe('{"action":"start"}');
  });

  it('andere Nutzer sehen den Stand, können aber nicht schalten; Fehler stehen im Klartext', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => (init
      ? new Response(JSON.stringify({ error: 'Start nicht möglich: Guthaben' }), { status: 409 })
      : new Response(JSON.stringify(view({ phase: 'running', ready: 7, total: 8 }))))));
    const { rerender } = render(<FleetPower mainHolder={false} />);
    const button = await screen.findByRole('button', { name: /an \(7 von 8\)/ });
    expect(button).toHaveProperty('disabled', true);
    rerender(<FleetPower mainHolder />);
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: 'Ja, ausschalten' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Start nicht möglich/));
  });
});
