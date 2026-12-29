import { describe, expect, it } from 'vitest';
import { normalizeDemoMotion, startDemo } from '../src/core/spatial/v2/demoMotion';
import { DEFAULT_EFFECT_SLOTS, effectSlotActive, normalizeEffectSlots } from '../src/core/spatial/v2/effectSlots';
import { motionCommandFromText } from '../src/core/spatial/v2/motionCommand';

describe('spatialMONK: vier Effekt-Tasten', () => {
  it('die Grundbelegung ist ausführbar und vier verschiedene Bahnen', () => {
    const commands = DEFAULT_EFFECT_SLOTS.map(motionCommandFromText);
    expect(commands.every((c) => c.ok)).toBe(true);
    expect(new Set(commands.map((c) => JSON.stringify(c))).size).toBe(4);
  });
  it('fremde oder unverständliche Belegungen fallen auf die Grundbelegung zurück', () => {
    const mine = 'Quadrat 12 Sekunden endlos';
    expect(normalizeEffectSlots([mine, 'nach Jupiter', 7])).toEqual([mine, ...DEFAULT_EFFECT_SLOTS.slice(1)]);
    expect(normalizeEffectSlots(null)).toEqual([...DEFAULT_EFFECT_SLOTS]);
    expect(normalizeEffectSlots(['x'.repeat(5000)])[0]).toBe(DEFAULT_EFFECT_SLOTS[0]);
  });
  it('erkennt nur genau den laufenden Effekt auf derselben Quelle', () => {
    for (const text of DEFAULT_EFFECT_SLOTS) {
      const c = motionCommandFromText(text);
      if (!c.ok) throw new Error(c.reason);
      const demo = normalizeDemoMotion(JSON.parse(JSON.stringify(startDemo(c.kind, 'channel1', 5, c.options))));
      expect(DEFAULT_EFFECT_SLOTS.filter((t) => effectSlotActive(t, demo, 'channel1'))).toEqual([text]);
      expect(effectSlotActive(text, demo, 'channel2')).toBe(false);
    }
  });
});
