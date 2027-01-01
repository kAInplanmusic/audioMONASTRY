/**
 * Bekannte Hersteller und Standard-MIDI.
 * Jedes Profil hat eine Default-Map. Ein unbekanntes Gerät fällt auf GENERIC.
 */

export interface ControllerBinding {
  /** 'cc:7' oder 'note:36' */
  control: string;
  /** plugin.parameter, z. B. mixer.ch1.volume */
  target: string;
  kind: 'absolute' | 'trigger';
}

export interface ControllerProfile {
  id: string;
  label: string;
  /** Namens-Stück, das im Port-Namen stehen muss. Leer = Fallback. */
  match: string;
  bindings: ControllerBinding[];
}

const mixer = (ch: number, cc: number): ControllerBinding => ({
  control: `cc:${cc}`,
  target: `mixer.channel${ch}.volume`,
  kind: 'absolute',
});

export const CONTROLLER_PROFILES: ControllerProfile[] = [
  {
    id: 'PUSH2',
    label: 'Ableton Push',
    match: 'push',
    bindings: [
      { control: 'note:36', target: 'drop.clip.1', kind: 'trigger' },
      { control: 'note:37', target: 'drop.clip.2', kind: 'trigger' },
      { control: 'note:92', target: 'drop.jump', kind: 'trigger' },
      { control: 'note:99', target: 'drop.drop', kind: 'trigger' },
      mixer(1, 71),
    ],
  },
  {
    id: 'APC40',
    label: 'Akai APC',
    match: 'apc',
    bindings: [mixer(1, 7), mixer(2, 8), { control: 'note:82', target: 'drop.drop', kind: 'trigger' }],
  },
  {
    id: 'LAUNCHPAD',
    label: 'Novation Launchpad',
    match: 'launchpad',
    bindings: [
      { control: 'note:11', target: 'drop.clip.1', kind: 'trigger' },
      { control: 'note:12', target: 'drop.clip.2', kind: 'trigger' },
    ],
  },
  {
    id: 'DDJ',
    label: 'Pioneer DDJ',
    match: 'ddj',
    bindings: [mixer(1, 13), mixer(2, 14), { control: 'note:11', target: 'drop.drop', kind: 'trigger' }],
  },
  {
    id: 'GENERIC',
    label: 'Standard-MIDI',
    match: '',
    bindings: [
      mixer(1, 7),
      { control: 'cc:10', target: 'mixer.channel1.pan', kind: 'absolute' },
      { control: 'note:36', target: 'drop.clip.1', kind: 'trigger' },
      { control: 'note:37', target: 'drop.drop', kind: 'trigger' },
      { control: 'note:44', target: 'deck.L.play', kind: 'trigger' },
    ],
  },
];

export function profileFor(name: string): ControllerProfile {
  const n = name.toLowerCase();
  return CONTROLLER_PROFILES.find((p) => p.match && n.includes(p.match)) ?? CONTROLLER_PROFILES[CONTROLLER_PROFILES.length - 1];
}

export function bindingFor(profile: ControllerProfile, control: string): ControllerBinding | null {
  return profile.bindings.find((b) => b.control === control) ?? null;
}

const deviceNames = new Map<string, string>();
export function rememberDevice(id: string, name: string): void { deviceNames.set(id, name); }
export function deviceName(id: string): string { return deviceNames.get(id) ?? ''; }

export function controlKey(messageType: string, parameter: number): string {
  if (messageType === 'cc') return `cc:${parameter}`;
  if (messageType === 'noteOn' || messageType === 'noteOff') return `note:${parameter}`;
  return '';
}
