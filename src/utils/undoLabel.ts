/** Anzeigename eines Undo-Schritts; der Server liefert die geänderten Einstellungsfelder. */
const NAMES: Readonly<Record<string, string>> = {
  gains: 'EQ-Bänder', qs: 'Bandbreite', types: 'Filtertyp', slopes: 'Steilheit', channels: 'Kanalmodus',
  preampDb: 'Vorpegel', ab: 'A/B', design: 'EQ-Entwurf', power: 'An/Aus', desk: 'Mischpult', rack: 'Dynamik',
  fx: 'Effekt', activeFx: 'Effekt', reverb: 'Hall', wetDry: 'Effektanteil', activePreset: 'Preset', preset: 'Preset',
  masterMe: 'Mastering', masterMeParams: 'Mastering', patterns: 'Pattern', bars: 'Takte', bpm: 'Tempo', prompt: 'Text',
  voice: 'Stimme', style: 'Stil', transport: 'Start/Stopp', automation: 'Automation', room: 'Raum', spatial: 'Raum',
  takeLanes: 'Takes', exportFormat: 'Exportformat', countInBars: 'Vorzähler', warp: 'Warp', warpOn: 'Warp',
};
export function undoLabelText(label: string | null | undefined): string {
  if (!label) return '';
  const ai = label.startsWith('KI: ');
  const more = label.endsWith(' …');
  const keys = label.slice(ai ? 4 : 0, more ? -2 : undefined).split(', ');
  const names = [...new Set(keys.map((key) => NAMES[key] ?? 'Einstellungen'))];
  return `${ai ? 'KI: ' : ''}${names.join(', ')}${more ? ' …' : ''}`;
}
