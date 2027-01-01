import type { PluginAudioBlock, PluginManifest, PluginParameterValue } from '../plugin_interface';
import { BasePluginAdapter } from './BasePluginAdapter';
import type { TrackType } from '../../types';
import { SOURCE_CHANNEL } from '../sourceChannels';

/** syntisamplerMONK – Synthesizer + Sampler + MCP-Steuerung (kanonische ID `syntisampler`). */
export class SyntiSamplerPluginAdapter extends BasePluginAdapter {
  public static readonly MANIFEST: PluginManifest = {
    id: 'syntisampler',
    name: 'syntisamplerMONK',
    version: '1.0.0',
    kind: 'audio-source',
    capabilities: ['audio-source', 'compute', 'ai'],
    latencySamples: 0,
    tailSamples: 0,
  };

  constructor() {
    super(SyntiSamplerPluginAdapter.MANIFEST);
  }

  /**
   * Block-Verarbeitung für syntisampler:
   * Synth, Pads und Muster rechnet `SyntiBank` im V2-Worklet; hier bleibt die
   * Pegel-Steuerung: Gain (0..2, Vorgabe 1) und Velocity-Skalierung (0..1, Vorgabe 1).
   * In-place, keine Allokation.
   */
  protected override onProcess(block: PluginAudioBlock): PluginAudioBlock {
    return this.applyGainVelocity(block);
  }

  protected override onParameter(parameter: PluginParameterValue): void {
    if (parameter.name === 'note') {
      const freq = this.numberParam(parameter, 440, 20, 20000);
      this.audio.noteOnWorklet(freq, 0.8);
    }
  }

  protected override async onCommand(command: {
    name: string;
    payload?: Record<string, unknown>;
  }): Promise<unknown> {
    const { controlBus } = await import('../../core/events/ControlBus');

    switch (command.name) {
      case 'trigger': {
      const start = (plan?: { startSample?: number } | null) => { const audio = this.context?.audio; if (audio?.triggerEventSynced) audio.triggerEventSynced(SOURCE_CHANNEL.syntisampler, 0.8, plan?.startSample ?? 0); else audio?.triggerEvent(SOURCE_CHANNEL.syntisampler, 0.8); };
        this.scheduleSyncStart(start);
        return { ok: true, track: SOURCE_CHANNEL.syntisampler };
      }
      case 'pattern_four':
      case 'pattern_random':
      case 'pattern_break': {
        const preset = command.name.replace('pattern_', '');
        controlBus.emit('monk:mcp-pattern', { preset });
        return { ok: true, preset };
      }
      case 'optional-voice': {
        // FEAT-P3-002: Phase-Distortion-Oszillator (Casio CZ) als V2-Quelle.
        const channel = (command.payload?.channel ?? SOURCE_CHANNEL.syntisampler) as TrackType;
        const freq = Number(command.payload?.freq ?? 440);
        const amount = Number(command.payload?.amount ?? 0.6);
        this.audio.setOptionalSynthVoice(channel, 'phase', freq, { amount });
        return { ok: true, block: 'phase-distortion', channel };
      }
      default:
        return super.onCommand(command);
    }
  }
}
