// @vitest-environment jsdom
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { AmXyPad } from '../src/components/am/amUi';

afterEach(cleanup);

/** Ohne Einheit war `left`/`top` ungültig: der Punkt klebte links oben (Testlauf 2026-12-24). */
describe('AmXyPad', () => {
  it.each([[0, 0, '50%', '50%'], [1, 1, '100%', '0%'], [-1, -1, '0%', '100%']])('zeichnet %d/%d bei %s/%s', (x, y, left, top) => {
    render(<AmXyPad x={x} y={y} onChange={() => {}} label="Feld" />);
    const pad = screen.getByRole('slider', { name: 'Feld' });
    expect(pad.style.getPropertyValue('--x')).toBe(left);
    expect(pad.style.getPropertyValue('--y')).toBe(top);
  });
});
