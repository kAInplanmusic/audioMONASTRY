/**
 * dropMONK-Befehle (Adapter): `play` und `autoDrop` legen dem DJ Vorschläge vor.
 * Kanal, Lautstärke und Einsatz bestimmt der DJ, nicht der Befehl (Betreiber 2026-12-29).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { onDropRequest, type DropRequest } from '../src/core/drop/dropRequests';
import { DropPluginAdapter } from '../src/plugins/adapters/DropPluginAdapter';

const command = (name: string, payload?: Record<string, unknown>) => new DropPluginAdapter().handleCommand({ name, payload } as never);
let off = () => {};
const listen = (result = { ok: true, proposed: 1 } as { ok: boolean; proposed?: number; reason?: string }) => {
  const seen = vi.fn(async (_r: DropRequest) => result);
  off = onDropRequest(seen);
  return seen;
};

describe('dropMONK-Befehle', () => {
  afterEach(() => off());

  it('play reicht die Datei als Vorschlag ein', async () => {
    const seen = listen();
    expect(await command('play', { url: '/api/media/uploads/d.wav', name: 'Drop', channel: 'channel3' })).toMatchObject({ ok: true });
    expect(seen.mock.calls).toEqual([[{ kind: 'audio', url: '/api/media/uploads/d.wav', name: 'Drop' }]]);
  });

  it('play ohne Datei wird abgelehnt', async () => {
    const seen = listen();
    expect(await command('play', { channel: 'channel1' })).toMatchObject({ ok: false });
    expect(seen).not.toHaveBeenCalled();
  });

  it('autoDrop verlangt neue Vorschläge, auf Wunsch mit einer bestimmten Spur', async () => {
    const seen = listen();
    await command('autoDrop');
    await command('autoDrop', { track: 'Titel X' });
    expect(seen.mock.calls.map((c) => c[0])).toEqual([{ kind: 'auto' }, { kind: 'auto', query: 'Titel X' }]);
  });

  it('gibt den Grund weiter und meldet, wenn dropMONK nicht läuft', async () => {
    listen({ ok: false, reason: 'Auf dem Pult läuft kein Titel.' });
    expect(await command('autoDrop')).toMatchObject({ ok: false, reason: 'Auf dem Pult läuft kein Titel.' });
    off();
    expect(await command('autoDrop')).toMatchObject({ ok: false, reason: expect.stringContaining('nicht eingeschaltet') });
  });
});
