// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LegalLinks } from '../src/components/LegalLinks';
import { renderLoginPage } from '../server/studioLogin';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const health = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body))));

it('zeigt Rechtslinks normal und bei nicht erreichbarem Server', async () => {
  health({ status: 'ok', privateMode: false });
  const { unmount } = render(<LegalLinks linkClassName="x" />);
  await Promise.resolve();
  expect(screen.getByText('Impressum')).toBeTruthy();
  unmount();
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
  render(<LegalLinks linkClassName="x" />);
  await Promise.resolve();
  expect(screen.getByText('Datenschutz')).toBeTruthy();
});

it('blendet sie im Privatmodus aus, auch auf der Anmeldeseite', async () => {
  health({ status: 'ok', privateMode: true });
  render(<LegalLinks linkClassName="x" trailing />);
  await waitFor(() => expect(screen.queryByText('Impressum')).toBeNull());
  expect(renderLoginPage({ next: '/', legalLinks: false })).not.toContain('impressum');
  expect(renderLoginPage({ next: '/' })).toContain('/impressum');
});
