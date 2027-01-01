import type { PluginManifest } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import { SOURCE_CHANNEL } from '../sourceChannels';

/** songMONK – Song-/Track-Generierung und Arrangement (kanonische ID `song`). */
export class SongPluginAdapter extends BasePluginAdapter {
  public static readonly MANIFEST: PluginManifest = {
    id: 'song',
    name: 'songMONK',
    version: '1.0.0',
    kind: 'audio-source',
    capabilities: ['ai', 'audio-source'],
    latencySamples: 0,
    tailSamples: 0,
  };

  constructor() {
    super(SongPluginAdapter.MANIFEST);
  }

  protected override async onCommand(command: {
    name: string;
    payload?: Record<string, unknown>;
  }): Promise<unknown> {
    // UI2-P0-003-F1: definierter Transport-Start für die SYNC-Taste. Ohne
    // SYNC sofort, mit SYNC taktgleich zu Main (scheduleSyncStart).
    if (command.name === 'play' || command.name === 'start') {
      const start = (plan?: { startSample?: number } | null) => { const audio = this.context?.audio; if (audio?.triggerEventSynced) audio.triggerEventSynced(SOURCE_CHANNEL.song, 0.8, plan?.startSample ?? 0); else audio?.triggerEvent(SOURCE_CHANNEL.song, 0.8); };
      this.scheduleSyncStart(start);
      return { ok: true, track: SOURCE_CHANNEL.song };
    }
    if (command.name !== 'generate') {
      return super.onCommand(command);
    }

    const prompt = String(command.payload?.prompt ?? command.payload?.text ?? '');
    const { controlBus } = await import('../../core/events/ControlBus');

    // Server-/AI-Pfad: abbrechbar, niemals im Audio-Echtzeitpfad.
    const signal = command.payload?.signal as AbortSignal | undefined;
    try {
      const res = await fetch('/api/song/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt,
          style: command.payload?.style,
          bpm: command.payload?.bpm,
          durationSeconds: command.payload?.durationSeconds,
        }),
        signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        throw new Error(`song generate failed: ${res.status} ${detail.slice(0, 200)}`);
      }
      const audio = await res.blob();
      if (!audio.size || !audio.type.startsWith('audio/')) throw new Error('Song API returned no audio');
      controlBus.emit('monk:song-result', { audio, prompt });
      return { ok: true, mimeType: audio.type, bytes: audio.size };
    } catch (err) {
      if (signal?.aborted) {
        return { ok: false, cancelled: true };
      }
      throw err;
    }
  }
}
