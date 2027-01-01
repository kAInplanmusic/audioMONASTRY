import type { PluginManifest } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import { SOURCE_CHANNEL } from '../sourceChannels';

/** soundMONK – Sound-Generierung und generative Audio-One-Shots (kanonische ID `sound`). */
export class SoundPluginAdapter extends BasePluginAdapter {
  public static readonly MANIFEST: PluginManifest = {
    id: 'sound',
    name: 'soundMONK',
    version: '1.0.0',
    kind: 'audio-source',
    capabilities: ['ai', 'audio-source'],
    latencySamples: 0,
    tailSamples: 0,
  };

  constructor() {
    super(SoundPluginAdapter.MANIFEST);
  }

  protected override async onCommand(command: {
    name: string;
    payload?: Record<string, unknown>;
  }): Promise<unknown> {
    if (command.name === 'trigger') {
      const start = (plan?: { startSample?: number } | null) => { const audio = this.context?.audio; if (audio?.triggerEventSynced) audio.triggerEventSynced(SOURCE_CHANNEL.sound, 0.8, plan?.startSample ?? 0); else audio?.triggerEvent(SOURCE_CHANNEL.sound, 0.8); };
      this.scheduleSyncStart(start);
      return { ok: true, track: SOURCE_CHANNEL.sound };
    }
    if (command.name === 'generate') {
      // Generative Beat-/Bass-/Atmosphären-Erzeugung: async, Worklet-/AI-Pfade.
      const { controlBus } = await import('../../core/events/ControlBus');
      controlBus.emit('monk:sound-generate', command.payload ?? {});
      return { ok: true };
    }
    return super.onCommand(command);
  }
}
