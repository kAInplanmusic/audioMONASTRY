/** Die CC, die ein Standard-Controller wirklich schickt. */
export const CC_NAMES: Record<number, string> = {
  1: 'Modulation',
  7: 'Lautstärke',
  10: 'Pan',
  11: 'Expression',
  64: 'Sustain',
  71: 'Resonanz',
  74: 'Cutoff',
  91: 'Hall',
  93: 'Chorus',
  120: 'All Sound Off',
  121: 'Reset Controller',
  123: 'All Notes Off',
};

export function ccName(controller: number): string {
  return CC_NAMES[controller] ?? `CC ${controller}`;
}
