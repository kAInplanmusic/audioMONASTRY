// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TakeoverHost } from '../src/components/TakeoverHost';

const ask = { requestId: 'r1', pluginId: 'song', fromUserId: 'me', toUserId: 'dj', deadline: 0, extended: false };
const show = (over: Partial<typeof ask> = {}) => {
  const onAnswer = vi.fn(), onExtend = vi.fn();
  const ui = (a: typeof ask) => <TakeoverHost ask={a} secondsLeft={5} notices={[]} onAnswer={onAnswer} onExtend={onExtend} />;
  const view = render(ui({ ...ask, ...over }));
  return { onAnswer, onExtend, extended: () => view.rerender(ui({ ...ask, extended: true })) };
};
afterEach(cleanup);

describe('Übernahme-Anfrage des DJ', () => {
  it('nennt Folge und Restzeit; die sichere Wahl hat den Fokus', () => {
    const { onAnswer } = show();
    expect(screen.getByRole('dialog', { name: 'Der DJ möchte songMONK übernehmen' }).textContent)
      .toContain('Ohne Antwort geht es in 5 s an den DJ. Deine Einstellungen bleiben erhalten.');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Behalten' }));
    fireEvent.click(screen.getByRole('button', { name: 'Behalten' }));
    fireEvent.click(screen.getByRole('button', { name: 'Abgeben' }));
    expect(onAnswer.mock.calls).toEqual([[false], [true]]);
  });

  it('gibt einmal mehr Zeit und lässt den Fokus danach nicht verschwinden', () => {
    const { onExtend, extended } = show();
    const more = screen.getByRole('button', { name: 'Mehr Zeit' });
    more.focus();
    fireEvent.click(more);
    expect(onExtend).toHaveBeenCalledTimes(1);
    extended();
    expect(screen.queryByRole('button', { name: 'Mehr Zeit' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Behalten' }));
  });
});
