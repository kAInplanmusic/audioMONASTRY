import { describe, expect, it } from 'vitest';
import { buildYue2RoleInput } from '../server/routes/voiceRoutes';

describe('YuE2 role input (handlers_fleet2026.yue2_song contract)', () => {
  it('always sends non-empty style and sectioned lyrics', () => {
    const input = buildYue2RoleInput({ clean: 'Nachts in der Stadt', styleClean: 'synthpop female vocal', bpmClean: 120, duration: 30 });
    expect(input.style).toBe('synthpop female vocal 120 bpm');
    expect(input.lyrics).toBe('[verse]\nNachts in der Stadt');
    expect(input.durationSeconds).toBe(30);
  });

  it('keeps lyrics that already carry section markers and falls back to the prompt as style', () => {
    const lyrics = '[verse]\nA\n\n[chorus]\nB';
    const input = buildYue2RoleInput({ clean: lyrics, styleClean: '', bpmClean: 0, duration: 8 });
    expect(input.lyrics).toBe(lyrics);
    expect(input.style.length).toBeGreaterThan(0);
  });
});
