/** Textzeilen der Textschicht (L4): kurz, in Großbuchstaben, nie leer. */
import { describe, expect, it } from 'vitest';
import { TEXTZEILEN_TRIGGER } from '../src/visuals/prompts';

describe('Textschicht des VisualMONK', () => {
  it('liefert Textzeilen für die Textschicht (L4)', () => {
    expect(TEXTZEILEN_TRIGGER.length).toBeGreaterThan(0);
    for (const zeile of TEXTZEILEN_TRIGGER) {
      expect(zeile).toBe(zeile.toUpperCase());
      expect(zeile.trim().length).toBeGreaterThan(2);
    }
  });
});
