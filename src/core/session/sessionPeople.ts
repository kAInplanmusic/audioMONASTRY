/**
 * Wer ist in der Session – mit fester Nummer und Farbe (Design: Nutzer 1–4)
 * =======================================================================
 * Jedes Gerät muss für denselben Menschen dieselbe Nummer und Farbe zeigen
 * (gleiche Kopie für alle). Den Platz vergibt der Server (`sessionSlots.ts`); er
 * bleibt für die Session fest. Ohne Serverangabe wird nach Kennung aufgefüllt.
 */
import { useSyncExternalStore } from 'react';
import { cleanStudioName } from './studioName';

const USER_COLORS = ['#4cc9f0', '#ffb703', '#e879f9', '#a3e635'] as const;

interface SessionPerson {
  userId: string;
  /** 1..4 */
  no: number;
  color: string;
  /** Name aus der Anmeldung; ohne Name „Nutzer 2". Gleiche Namen bekommen ihre Nummer dazu. */
  name: string;
  me: boolean;
}

interface PeopleState {
  me: string;
  people: SessionPerson[];
}

let state: PeopleState = { me: '', people: [] };
const listeners = new Set<() => void>();
/** Letzter bekannter Name je Kennung: wer kurz die Verbindung verliert, heißt weiter so. */
const lastNames = new Map<string, string>();

function computePeople(me: string, others: readonly string[], slots: Readonly<Record<string, number>>, names: Readonly<Record<string, string>>): SessionPerson[] {
  const ids = Array.from(new Set([me, ...others].filter(Boolean))).sort();
  const taken = new Map<number, string>();
  for (const id of ids) {
    const n = slots[id];
    if (Number.isInteger(n) && n >= 1 && n <= 4 && !taken.has(n)) taken.set(n, id);
  }
  const placed = new Set(taken.values());
  for (const id of ids) {
    if (placed.has(id)) continue;
    const n = [1, 2, 3, 4].find((x) => !taken.has(x));
    if (n) taken.set(n, id);
  }
  const nameOf = (id: string) => (Object.hasOwn(names, id) ? cleanStudioName(names[id]) : '');
  const display = (no: number, id: string) => {
    const name = nameOf(id);
    if (!name) return `Nutzer ${no}`;
    return ids.some((x) => x !== id && nameOf(x).toLowerCase() === name.toLowerCase()) ? `${name} ${no}` : name;
  };
  return [...taken.entries()].sort(([a], [b]) => a - b)
    .map(([no, userId]) => ({ userId, no, color: USER_COLORS[no - 1], name: display(no, userId), me: userId === me }));
}

/** Von der App bei jeder Session-Änderung gesetzt. */
export function setSessionPeople(me: string, others: readonly string[], slots: Readonly<Record<string, number>> = {}, names: Readonly<Record<string, string>> = {}): void {
  const people = computePeople(me, others, slots, names);
  const same = state.me === me
    && state.people.length === people.length
    && state.people.every((p, i) => p.userId === people[i].userId && p.no === people[i].no && p.name === people[i].name);
  for (const p of people) lastNames.set(p.userId, p.name);
  if (same) return;
  state = { me, people };
  listeners.forEach((l) => l());
}

function getSessionPeople(): PeopleState {
  return state;
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function useSessionPeople(): PeopleState {
  return useSyncExternalStore(subscribe, getSessionPeople, getSessionPeople);
}

/** Anzeige für einen Halter: „du", Name, „Nutzer 2" oder „frei". */
export function personLabel(userId: string | null | undefined, s: PeopleState = state): string {
  if (!userId) return 'frei';
  if (userId === s.me) return 'du';
  const p = s.people.find((x) => x.userId === userId);
  return p ? p.name : lastNames.get(userId) ?? userId.replace(/^user-/, 'u');
}

export function personColor(userId: string | null | undefined, s: PeopleState = state): string {
  if (!userId) return '#ffffff';
  return s.people.find((x) => x.userId === userId)?.color ?? '#9aa6bb';
}
