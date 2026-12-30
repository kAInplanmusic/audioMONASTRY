// @vitest-environment jsdom
/** Pegel ausgeschalteter Plugins hören nicht mit: sie zeichnen nicht bei jedem Bild neu. */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ peak: 1 }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: { readMeterValues: () => ({ peakHoldL: h.peak, peakHoldR: h.peak }), readWaveform: () => {} } }));
const { useMainLevel } = await import('../src/core/audio/mainLevel');

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('ohne Bedarf kein Abo, beim Einschalten sofort echte Werte, danach wieder Stille', () => {
  let frame: (() => void) | null = null;
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => { frame = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { frame = null; });
  let renders = 0;
  const Meter = ({ on }: { on: boolean }) => { renders += 1; return <i>{useMainLevel(on).level}</i>; };
  const ui = render(<Meter on={false} />);
  expect(frame).toBeNull();
  ui.rerender(<Meter on />);
  act(() => frame!());
  expect(ui.container.textContent).toBe('1');
  ui.rerender(<Meter on={false} />);
  expect([ui.container.textContent, frame, renders]).toEqual(['0', null, 4]);
});
