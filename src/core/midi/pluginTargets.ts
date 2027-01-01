/** Ziele, auf die ein Regler oder Pad gelegt werden kann. */
export const PLUGIN_TARGETS: readonly { id: string; label: string }[] = [
  { id: 'mixer.channel1.volume', label: 'Mixer Kanal 1 Lautstärke' },
  { id: 'mixer.channel2.volume', label: 'Mixer Kanal 2' },
  { id: 'mixer.channel3.volume', label: 'Mixer Kanal 3' },
  { id: 'mixer.channel4.volume', label: 'Mixer Kanal 4' },
  { id: 'drop.length', label: 'dropMONK Länge' },
  { id: 'drop.jump', label: 'dropMONK Jump' },
  { id: 'drop.drop', label: 'dropMONK Drop' },
  { id: 'drop.clip.1', label: 'dropMONK Clip 1' },
  { id: 'drop.clip.2', label: 'dropMONK Clip 2' },
  { id: 'synth.cutoff', label: 'Synth Cutoff' },
  { id: 'synth.resonance', label: 'Synth Resonanz' },
];

export function applyTarget(target: string, value01: number): { plugin: string; key: string; value: number } | null {
  const [plugin, ...rest] = target.split('.');
  if (!plugin || rest.length === 0) return null;
  return { plugin, key: rest.join('.'), value: Math.max(0, Math.min(1, value01)) };
}
