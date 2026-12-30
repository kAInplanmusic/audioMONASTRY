// @vitest-environment jsdom
/** Pegel ausgeschalteter Plugins hören nicht mit; laufende Pegel bewegen nur ihren Balken, React zeichnet nicht mit. */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ peak: 1 }));
vi.mock('../src/utils/audioEngine', () => ({ audioEngine: { readMeterValues: () => ({ peakHoldL: h.peak, peakHoldR: h.peak }), readWaveform: () => {} } }));
const { onMainLevel, readMainLevel } = await import('../src/core/audio/mainLevel');
const { LiveMeter } = await import('../src/components/am/live');

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('ohne Bedarf kein Abo, beim Einschalten sofort echte Werte, danach wieder Stille', () => {
  let frame: ((now: number) => void) | null = null;
  vi.stubGlobal('requestAnimationFrame', (cb: (now: number) => void) => { frame = cb; return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => { frame = null; });
  let renders = 0;
  const Meter = ({ on }: { on: boolean }) => { renders += 1; return <LiveMeter level={() => (on ? readMainLevel().level : 0)} listen={on ? onMainLevel : null} />; };
  const ui = render(<Meter on={false} />);
  const height = () => ui.container.querySelector('i')!.style.height;
  expect(frame).toBeNull();
  ui.rerender(<Meter on />);
  act(() => frame!(0));
  expect(height()).toBe('100%');
  h.peak = 0.001;
  act(() => frame!(16));
  expect(height()).toBe('100%'); // höchstens 30 Bilder je Sekunde
  h.peak = 1;
  act(() => frame!(20));
  h.peak = 0.001;
  act(() => frame!(33));
  expect(height()).toBe('100%'); // der Spitzenwert dazwischen geht nicht verloren
  act(() => frame!(66));
  expect(height()).toBe('0%');
  ui.rerender(<Meter on={false} />);
  expect([height(), frame, renders]).toEqual(['0%', null, 3]);
});
