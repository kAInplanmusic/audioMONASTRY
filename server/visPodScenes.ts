/**
 * Szenenliste für den vis-Pod: eine kleine Auswahl aus der eigenen Clip-Bank.
 *
 * Ohne Medien zeigt der Pod nur das generative Feld; seine Effektkette arbeitet auf Clips. Der Pod lädt alle Clips beim Start
 * nacheinander und spielt sie gleichzeitig ab, deshalb nur wenige. Er zeigt sie der Reihe nach, darum wechseln sich die
 * Energiestufen ab.
 *
 * Ausgewählt wird nur hier und nur aus der Whitelist der Bank (`BANK_R2_SOURCES`), nie aus Angaben des Browsers. Der Pod bekommt
 * je Clip eine kurzlebige Lese-URL auf genau dieses Objekt (wie der stems-Pod), keine Schlüssel und keine App-Tokens.
 */
import { BANK_R2_SOURCES } from '../src/visuals/visualBank';
import { ALL_POOL, type PoolEntry } from '../src/visuals/poolManifest';
import { resolveR2Config, type R2Env } from './r2Config.ts';
import { presignUrl } from './s3Presign.ts';

export const POD_SCENES_PER_ENERGY = 3;
const URL_TTL_S = 900;
/** Obergrenze der Standzeit; wann gewechselt wird, bestimmt die Regie über `/visual/look`. */
const SCENE_MAX_S = 30;
const ENERGIES = ['ruhig', 'mittel', 'hart'] as const;

export interface PodScene {
  id: string;
  label: string;
  kind: 'clip';
  src: string;
  durationS: number;
  mood: string;
  energy: string;
}

/** Nur die Grundfassung jedes Clips: Varianten desselben Motivs wären in einer so kurzen Liste Wiederholung. */
const BASE_CLIPS: readonly PoolEntry[] = ALL_POOL.filter((e) => e.kind === 'clip' && Object.hasOwn(BANK_R2_SOURCES, e.id)
  && !/_(loop|slow|fast|mirror|quadrat|wide|hue15|grau)$/.test(e.id));

/** Je Energiestufe einige Clips, möglichst verschiedene Stimmungen; Reihenfolge ruhig, mittel, hart, ruhig … */
export function pickPodClips(random: () => number = Math.random, perEnergy = POD_SCENES_PER_ENERGY): PoolEntry[] {
  const byEnergy = ENERGIES.map((energy) => {
    const rest = BASE_CLIPS.filter((e) => e.energy === energy);
    const picked: PoolEntry[] = [];
    while (picked.length < perEnergy && rest.length > 0) {
      const fresh = rest.filter((e) => !picked.some((p) => p.mood === e.mood));
      const from = fresh.length > 0 ? fresh : rest;
      const next = from[Math.min(from.length - 1, Math.floor(random() * from.length))];
      picked.push(next);
      rest.splice(rest.indexOf(next), 1);
    }
    return picked;
  });
  return Array.from({ length: perEnergy }, (_, i) => byEnergy.flatMap((list) => list[i] ?? [])).flat();
}

/** Szenenliste mit Lese-URLs; leer ohne erreichbaren Speicher (der Pod zeigt dann das generative Feld). */
export function podScenes(env: R2Env = process.env, random: () => number = Math.random, now = new Date()): PodScene[] {
  const cfg = resolveR2Config(env);
  if (!cfg.configured || !cfg.hasCredentials || !cfg.endpoint.startsWith('https://')) return [];
  return pickPodClips(random).map((clip) => ({
    id: clip.id,
    label: clip.label ?? clip.id,
    kind: 'clip',
    src: presignUrl(cfg, 'GET', BANK_R2_SOURCES[clip.id], URL_TTL_S, now),
    durationS: SCENE_MAX_S,
    mood: clip.mood,
    energy: clip.energy,
  }));
}
