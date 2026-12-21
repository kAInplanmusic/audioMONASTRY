import { describe, expect, it } from 'vitest';
import { assignSessionSlots } from '../src/core/session/sessionSlots';
import { personColor, personLabel, setSessionPeople } from '../src/core/session/sessionPeople';

describe('feste Plätze für Nummer und Farbe', () => {
  it('Beitritt ändert keinen vorhandenen Platz, auch wenn die Kennung vorher sortiert', () => {
    const slots = assignSessionSlots(new Map(), ['user-z']);
    assignSessionSlots(slots, ['user-z', 'user-a']);
    expect(Object.fromEntries(slots)).toEqual({ 'user-z': 1, 'user-a': 2 });
  });

  it('kurze Trennung behält den Platz, Neuladen mit neuer Kennung bekommt die alte Nummer', () => {
    const slots = assignSessionSlots(new Map(), ['a', 'b', 'c']);
    assignSessionSlots(slots, ['a', 'c']);
    assignSessionSlots(slots, ['a', 'c', 'b']);
    expect(slots.get('b')).toBe(2);
    assignSessionSlots(slots, ['a', 'c']);
    assignSessionSlots(slots, ['a', 'c', 'b-neu']);
    expect(Object.fromEntries(slots)).toEqual({ a: 1, c: 3, 'b-neu': 2 });
  });

  it('ein Fünfter bekommt keinen Platz und verdrängt niemanden', () => {
    const slots = assignSessionSlots(new Map(), ['a', 'b', 'c', 'd', 'e']);
    expect([...slots.keys()]).toEqual(['a', 'b', 'c', 'd']);
  });

  it('alle Geräte zeigen dieselbe Nummer und Farbe', () => {
    const slots = { 'user-z': 1, 'user-a': 2 };
    setSessionPeople('user-z', ['user-a'], slots);
    expect(personLabel('user-a')).toBe('Nutzer 2');
    const color = personColor('user-z');
    setSessionPeople('user-a', ['user-z'], slots);
    expect(personLabel('user-z')).toBe('Nutzer 1');
    expect(personColor('user-z')).toBe(color);
  });

  it('ohne Serverplätze bleiben Nummern eindeutig', () => {
    setSessionPeople('b', ['a', 'c'], { c: 1 });
    expect(personLabel('c')).toBe('Nutzer 1');
    expect(personLabel('a')).toBe('Nutzer 2');
  });
});
