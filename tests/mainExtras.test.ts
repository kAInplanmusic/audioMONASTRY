import { expect, it } from 'vitest';
import { MainExtras } from '../src/core/audio/monitor/mainExtras';

const node = (name: string) => {
  const to = new Set<string>();
  return { name, to, connect(d: { name: string }) { to.add(d.name); }, disconnect(d: { name: string }) { if (!to.delete(d.name)) throw new Error('nicht verbunden'); } } as unknown as AudioNode & { to: Set<string> };
};

it('jeder Abgriff bekommt alle fremden Anteile, nur niemand seinen eigenen zurück', () => {
  const x = new MainExtras(), a = node('a'), b = node('b'), rec = node('rec'), toA = node('toA'), toB = node('toB');
  x.setSource('a', a);
  x.addTap(rec); x.addTap(toA, 'a'); x.addTap(toB, 'b');
  x.setSource('b', b); // kommt später dazu
  expect([...a.to].sort()).toEqual(['rec', 'toB']);
  expect([...b.to].sort()).toEqual(['rec', 'toA']);
  x.removeTap(rec); x.removeTap(rec);
  expect([...a.to]).toEqual(['toB']);
  const b2 = node('b2');
  x.setSource('b', b2);
  expect([...b.to]).toEqual([]);
  expect([...b2.to]).toEqual(['toA']);
  x.setSource('b', null);
  expect([...b2.to]).toEqual([]);
});
