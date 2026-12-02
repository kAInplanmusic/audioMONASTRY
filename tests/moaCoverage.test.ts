import { describe, expect, it } from 'vitest';
import { listRegisteredPluginCommands } from '../src/core/voice/pluginCommandRegistry';
import { parseCatalogEntry } from '../src/core/ai/dawExecutor';
import { PLUGIN_COMMAND_CATALOG } from '../src/utils/prompts';

/** Extrahiert die Aktionsnamen aus dem MOA-Katalog (set_tempo(bpm) → set_tempo). */
function catalogActions(): { pluginId: string; action: string }[] {
  const out: { pluginId: string; action: string }[] = [];
  for (const [pluginId, spec] of Object.entries(PLUGIN_COMMAND_CATALOG)) {
    for (const { name } of parseCatalogEntry(spec)) out.push({ pluginId, action: name });
  }
  return out;
}

describe('MOA-Kommando-Abdeckung (Audit)', () => {
  it('jeder Katalog-Befehl hat einen registrierten Handler', () => {
    const registered = new Set(listRegisteredPluginCommands().map((c) => `${c.pluginId}:${c.action}`));
    const missing = catalogActions().filter((c) => !registered.has(`${c.pluginId}:${c.action}`));
    expect(missing).toEqual([]);
  });

  it('transport/play/stop und syntisampler/note sind als Plugin-Kommandos registriert', () => {
    const registered = listRegisteredPluginCommands();
    expect(registered).toContainEqual({ pluginId: 'transport', action: 'play' });
    expect(registered).toContainEqual({ pluginId: 'transport', action: 'stop' });
    expect(registered).toContainEqual({ pluginId: 'syntisampler', action: 'note' });
    expect(registered).toContainEqual({ pluginId: 'perfor', action: 'mode' });
    expect(registered).toContainEqual({ pluginId: 'effect', action: 'automate' });
  });
});
