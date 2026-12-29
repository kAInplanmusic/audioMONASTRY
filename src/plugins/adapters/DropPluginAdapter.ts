import type { PluginManifest } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import { requestDrop } from '../../core/drop/dropRequests';

/** dropMONK – Live Drops, One-Shots, Performance-Samples (kanonische ID `drop`). */
export class DropPluginAdapter extends BasePluginAdapter {
  public static readonly MANIFEST: PluginManifest = {
    id: 'drop',
    name: 'dropMONK',
    version: '1.0.0',
    kind: 'analysis',
    capabilities: ['analysis', 'library'],
    latencySamples: 0,
    tailSamples: 0,
  };

  constructor() {
    super(DropPluginAdapter.MANIFEST);
  }

  protected override async onCommand(command: {
    name: string;
    payload?: Record<string, unknown>;
  }): Promise<unknown> {
    if (command.name === 'pattern') {
      const { controlBus } = await import('../../core/events/ControlBus');
      const preset = String(command.payload?.preset ?? 'build');
      controlBus.emit('monk:drop-pattern', { preset });
      return { ok: true, preset };
    }
    // Drops spielt nur der DJ: beides legt ihm Vorschläge vor („Für den DJ“).
    if (command.name === 'play') {
      const { url, name } = command.payload ?? {};
      if (typeof url !== 'string' || !url) return { ok: false, reason: 'keine url' };
      return requestDrop({ kind: 'audio', url, ...(typeof name === 'string' ? { name } : {}) });
    }
    if (command.name === 'autoDrop') {
      const query = command.payload?.query ?? command.payload?.track;
      return requestDrop({ kind: 'auto', ...(typeof query === 'string' && query ? { query } : {}) });
    }
    return super.onCommand(command);
  }
}
