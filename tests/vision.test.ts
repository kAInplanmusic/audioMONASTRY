import { describe, expect, it } from 'vitest';
import { VISION_STYLES, VISION_STYLE_SUFFIX, buildVisionPrompt, suggestVisionStyle } from '../src/core/ai/vision/visionPrompt';
import { AiVisionFeedbackSchema } from '../shared/schemas.ts';
import { aggregateFeedback, normalizeRating, normalizeTags, topStyles } from '../src/core/ai/vision/visualFeedback';

describe('VisualMONK – Vision-Prompt', () => {
  it('baut aus Text + Stil einen Prompt', () => {
    const p = buildVisionPrompt({ text: 'ein einsamer Leuchtturm im Sturm', style: 'noir' });
    expect(p).toContain('ein einsamer Leuchtturm im Sturm');
    expect(p).toContain('film noir');
  });

  it('nimmt Tempo, Energie und Mood-Tags auf', () => {
    const fast = buildVisionPrompt({ text: 'x', bpm: 174, energy: 0.9 });
    expect(fast).toContain('174 bpm');
    expect(fast).toContain('explosive');
    const slow = buildVisionPrompt({ text: 'y', bpm: 90, energy: 0.1 });
    expect(slow).toContain('slow tempo 90 bpm');
    expect(slow).toContain('calm ambient');
    const tags = buildVisionPrompt({ prompt: 'z', moodTags: ['techno', 'dark', ''] } as never);
    expect(tags).toContain('techno');
    expect(tags).toContain('dark');
  });

  it('fällt ohne Eingaben auf einen Ambient-Prompt zurück und begrenzt die Länge', () => {
    expect(buildVisionPrompt({})).toContain('abstract ambient visual');
    const long = buildVisionPrompt({ text: 'a'.repeat(5000) });
    expect(long.length).toBeLessThanOrEqual(1200);
    expect(buildVisionPrompt({ text: ' same ', bpm: 128 })).toBe(buildVisionPrompt({ text: ' same ', bpm: 128 }));
  });

  it('hat für jeden Stil einen Zusatz', () => {
    for (const s of VISION_STYLES) expect(VISION_STYLE_SUFFIX[s]).toBeTruthy();
  });

  it.each(VISION_STYLES)('%s: deterministisch, vollständig auch bei Überlänge und Extremwerten, ohne Strobe', (style) => {
    const extreme = { text: 'Titel '.repeat(500), style, bpm: 1e9, energy: 1e9, moodTags: Array(50).fill('x'.repeat(200)) };
    for (const input of [{ style }, { text: 'Hafen', style, bpm: 128, energy: 0.5 }, extreme, { ...extreme, bpm: Number.NaN, energy: -Infinity }]) {
      const prompt = buildVisionPrompt(input);
      expect(buildVisionPrompt(input)).toBe(prompt);
      expect(prompt.endsWith(VISION_STYLE_SUFFIX[style])).toBe(true);
      expect(prompt.length).toBeLessThanOrEqual(1200);
      expect(prompt).not.toMatch(/strob|flicker|flash|blink|NaN|Infinity/i);
    }
  });

  it('alle 12 Stile bleiben bei gleichem, langem Text unterscheidbar', () => {
    expect(new Set(VISION_STYLES.map((style) => buildVisionPrompt({ text: 'a'.repeat(5000), style }))).size).toBe(12);
  });

});

describe('VisualMONK – Stil aus dem Set (AUTO-Modus)', () => {
  it('wählt den Stil aus Energie und Tempo', () => {
    expect(suggestVisionStyle({ energy: 0.9, bpm: 150 })).toBe('industrial');
    expect(suggestVisionStyle({ energy: 0.8, bpm: 100 })).toBe('fire');
    expect(suggestVisionStyle({ energy: 0.5, bpm: 128 })).toBe('psychedelic');
    expect(suggestVisionStyle({ energy: 0.5, bpm: 90 })).toBe('cosmic');
    expect(suggestVisionStyle({ energy: 0.3, bpm: 130 })).toBe('geometry');
    expect(suggestVisionStyle({ energy: 0.3, bpm: 90 })).toBe('liquid');
    expect(suggestVisionStyle({ energy: 0.1 })).toBe('abstract');
    // Default-Energie 0.4, kein Tempo -> liquid
    expect(suggestVisionStyle({})).toBe('liquid');
  });

  it('ist deterministisch und liegt innerhalb der Stil-Liste', () => {
    for (const energy of [0, 0.2, 0.5, 0.9]) {
      const a = suggestVisionStyle({ energy, bpm: 128 });
      const b = suggestVisionStyle({ energy, bpm: 128 });
      expect(a).toBe(b);
      expect(VISION_STYLES).toContain(a);
    }
  });
});


describe('VisualMONK – Selbstlern-Loop (Feedback)', () => {
  it('normalisiert Bewertungen auf 1..5', () => {
    expect(normalizeRating(4.4)).toBe(4);
    expect(normalizeRating('5')).toBe(5);
    expect(normalizeRating(0)).toBeNull();
    expect(normalizeRating(6)).toBeNull();
    expect(normalizeRating('x')).toBeNull();
    expect(normalizeRating(Number.NaN)).toBeNull();
  });

  it('bereinigt Tags', () => {
    expect(normalizeTags([' techno ', 'dark', 'techno', '', 3])).toEqual(['techno', 'dark', '3']);
    expect(normalizeTags('nope')).toEqual([]);
  });

  it('aggregiert Feedback', () => {
    expect(aggregateFeedback([])).toEqual({ count: 0, avgRating: 0, keepRatio: 0 });
    const agg = aggregateFeedback([
      { generationId: 'a', rating: 5, keep: true },
      { generationId: 'b', rating: 3, keep: true },
      { generationId: 'c', rating: 1, keep: false },
    ]);
    expect(agg.count).toBe(3);
    expect(agg.avgRating).toBe(3);
    expect(agg.keepRatio).toBe(0.67);
  });

  it('waehlt die besten Stile mit Mindest-Feedback', () => {
    const rows = [
      { style: 'cosmic', avgRating: 4.8, feedbackCount: 5 },
      { style: 'noir', avgRating: 4.9, feedbackCount: 1 },
      { style: 'fire', avgRating: 4.2, feedbackCount: 3 },
      { style: null, avgRating: 5, feedbackCount: 9 },
    ];
    expect(topStyles(rows, { minFeedback: 2, limit: 2 })).toEqual(['cosmic', 'fire']);
  });

  it('haelt das Feedback-Schema deckungsgleich', () => {
    expect(AiVisionFeedbackSchema.safeParse({ generationId: 'g1', rating: 4 }).success).toBe(true);
    expect(AiVisionFeedbackSchema.safeParse({ generationId: 'g1', rating: 9 }).success).toBe(false);
    expect(AiVisionFeedbackSchema.safeParse({ rating: 4 }).success).toBe(false);
  });
});
