// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { HolderTag } from '../src/components/HeaderPluginIcon';

afterEach(cleanup);

describe('Halter am Kopf-Symbol', () => {
  it('zeigt Name in der Nutzerfarbe, aber nicht doppelt für Screenreader', () => {
    const { container } = render(<HolderTag status="locked" name="Patrick" color="#ffb703" />);
    const tag = container.querySelector<HTMLElement>('.am-holder')!;
    expect(tag.textContent).toBe('Patrick');
    expect(tag.style.getPropertyValue('--u')).toBe('#ffb703');
    // Der Name steht schon im aria-label des Symbols.
    expect(tag.getAttribute('aria-hidden')).toBe('true');
  });

  it('bleibt bei freien Plugins weg', () => {
    expect(render(<HolderTag status="free" name="frei" color="#ffffff" />).container.innerHTML).toBe('');
  });
});
