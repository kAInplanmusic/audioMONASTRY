// @vitest-environment jsdom
/**
 * Großansicht (Betreiber 2026-12-30): eigene Plugins füllen auf Handy und Tablet
 * den ganzen Bildschirm; oben wechselt man zwischen ihnen oder zurück zum Studio.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => vi.fn());
const layout = vi.hoisted(() => ({ device: 'phone' }));
vi.mock('../src/hooks/useDeviceLayout', () => ({ setNativeViewport: native, useDeviceLayout: () => layout }));

import { closeBigView, openBigView, readBigView, setOwnBigViews } from '../src/hooks/useBigView';
import { BigViewOpenButton, BigViewPhoneButton, BigViewTabs } from '../src/components/BigView';

beforeEach(() => { act(() => { closeBigView(); setOwnBigViews([]); }); native.mockClear(); layout.device = 'phone'; });
afterEach(cleanup);

describe('Merker', () => {
  it('öffnet nur eine Großansicht und zeichnet dabei in echter Breite', () => {
    setOwnBigViews(['mixer', 'drumsampler']);
    openBigView('mixer');
    openBigView('drumsampler');
    expect(readBigView().current).toBe('drumsampler');
    // Beim Wechsel nie zurück auf die verkleinerte Kopie, sonst springt das Bild.
    expect(native.mock.calls).toEqual([['big', true], ['big', true]]);
    closeBigView();
    expect(readBigView().current).toBeNull();
    expect(native).toHaveBeenLastCalledWith('big', false);
  });

  it('schließt, wenn man das Plugin nicht mehr hält', () => {
    setOwnBigViews(['mixer', 'drumsampler']);
    openBigView('drumsampler');
    setOwnBigViews(['mixer']);
    expect(readBigView().current).toBeNull();
  });

  it('lässt die DJ-Ansicht offen, wenn der Mixer wechselt: dann schaut man zu', () => {
    setOwnBigViews(['mixer']);
    openBigView('mixer');
    setOwnBigViews([]);
    expect(readBigView().current).toBe('mixer');
  });

  it('öffnet kein fremdes Plugin', () => {
    openBigView('drumsampler');
    expect(readBigView().current).toBeNull();
  });
});

describe('Leiste oben', () => {
  it('wechselt zwischen den eigenen Plugins und zurück zum Studio', () => {
    act(() => { setOwnBigViews(['mixer', 'drumsampler']); openBigView('drumsampler'); });
    render(<BigViewTabs />);
    expect(screen.getByRole('button', { name: 'drumsampler' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'DJ' }));
    expect(readBigView().current).toBe('mixer');
    fireEvent.click(screen.getByRole('button', { name: /Studio/ }));
    expect(readBigView().current).toBeNull();
  });

  it('zeigt ohne zweites Plugin nur den Weg zurück', () => {
    act(() => { setOwnBigViews(['drumsampler']); openBigView('drumsampler'); });
    render(<BigViewTabs />);
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});

describe('Öffnen', () => {
  it('Knopf am Plugin nur auf Handy und Tablet und nur beim eigenen Plugin', () => {
    act(() => setOwnBigViews(['drumsampler']));
    const { rerender } = render(<BigViewOpenButton id="drumsampler" name="drumsamplerMONK" />);
    fireEvent.click(screen.getByRole('button', { name: 'drumsamplerMONK groß öffnen' }));
    expect(readBigView().current).toBe('drumsampler');
    rerender(<BigViewOpenButton id="eq" name="eqMONK" />);
    expect(screen.queryByRole('button')).toBeNull();
    layout.device = 'desktop';
    rerender(<BigViewOpenButton id="drumsampler" name="drumsamplerMONK" />);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('großer Knopf am Handy führt zum eigenen Plugin, sonst in die DJ-Ansicht', () => {
    render(<BigViewPhoneButton />);
    expect(screen.getByRole('button').textContent).toContain('DJ-Ansicht öffnen');
    act(() => setOwnBigViews(['drumsampler']));
    expect(screen.getByRole('button').textContent).toContain('drumsamplerMONK groß öffnen');
    act(() => setOwnBigViews(['mixer', 'drumsampler']));
    expect(screen.getByRole('button').textContent).toContain('DJ-Ansicht öffnen');
    fireEvent.click(screen.getByRole('button'));
    expect(screen.queryByRole('button')).toBeNull();
  });
});
