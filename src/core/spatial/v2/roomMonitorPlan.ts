import type { SpatialVec2, SpatialSpeakerV2 } from './model';
import type { ClubPlan, SpatialClubCount } from './clubPlanner';
import { normalizePanLaw } from './panLaw';
import { planRoomLayout, type SpatialRoomSetup } from './roomSetup';

/**
 * spatialMONK · EIN Plan für Bus, Meter, Demo und Visualisierung (TODO 5.1).
 *
 * Quelle ist ausschließlich der Session-Raum (`room`): Größe, Satellitenzahl
 * 12/16/24/32, korrigierte Positionen, L/R-Anker und Subs. Busskanal =
 * Index in Azimut-Reihenfolge der korrigierten Positionen (kanonische,
 * logische Spatial-Kanäle). Physische Ausgänge (`deviceMap`) sind davon
 * getrennt und werden erst im Ausgangs-Router angewandt.
 *
 * Reine Funktion, nur auf dem Haupt-Thread; der Audio-Thread bekommt das
 * Ergebnis per Nachricht und tauscht vorbelegte Puffer (keine Allokation im Render).
 */
export const SPATIAL_MAX_SATELLITES = 32;
export const SPATIAL_MAX_SUBS = 2;
/**
 * Solo-Pegelgrenze: der Solo-Satellit bekommt höchstens −6 dB (Faktor ≈ 0,501).
 * Grund: Solo legt eine Quelle, die vorher auf zwei Nachbarn verteilt war, ganz
 * auf einen Lautsprecher; die Grenze verhindert einen unerwarteten Pegelsprung
 * auf einem einzelnen Kanal (Lautsprecher-/Gehörschutz). Nie Verstärkung > 1.
 */
export const SOLO_GAIN_CAP_DB = -6;
export const SOLO_GAIN_CAP = Math.pow(10, SOLO_GAIN_CAP_DB / 20);
/** Rampe für Mute/Solo-Wechsel (linear, klickfrei). */
export const CHANNEL_GAIN_RAMP_MS = 10;
const SOUND_SPEED_MPS = 343.2;

export interface RoomMonitorPlan {
  /** Plan mit korrigierten Positionen; `outputChannel` = Busskanal. */
  plan: ClubPlan;
  /** Stabiler Vergleichsschlüssel (Änderung ⇒ Plan per Nachricht tauschen). */
  key: string;
  count: SpatialClubCount;
  /** Lautsprecher-ID je Busskanal. */
  speakerIds: string[];
  channelOf: Record<string, number>;
  /** Zielverstärkung je Busskanal (1, 0 = stumm, SOLO_GAIN_CAP = Solo). */
  channelGains: number[];
  /** Für die Messanzeige: stumm (auch durch Solo eines anderen). */
  muted: boolean[];
  /** Nicht zugeordneter Ausgang (nur sobald überhaupt etwas zugeordnet ist). */
  unassigned: boolean[];
  /** Physischer Ausgang je Busskanal (`deviceMap`), `null` = nicht zugeordnet. */
  deviceChannels: (number | null)[];
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const azimuth = (p: SpatialVec2, l: SpatialVec2) =>
  (Math.atan2(p.x - l.x, p.y - l.y) * 180 / Math.PI + 360) % 360;

/** Raum → Monitor-/Busplan. `null`, wenn der Raum keinen gültigen Plan ergibt. */
export function roomMonitorPlan(setup: SpatialRoomSetup): RoomMonitorPlan | null {
  const layout = planRoomLayout(setup);
  const base = layout.plan;
  if (!base) return null;
  const listener = base.listenerM;
  const sats = layout.speakers.filter((s) => s.role === 'satellite');
  const subsIn = layout.speakers.filter((s) => s.role === 'subwoofer');
  if (sats.length !== setup.satellites || sats.length > SPATIAL_MAX_SATELLITES) return null;
  const wall = new Map(base.satellites.map((s) => [s.id, s.wall]));
  const dists = sats.map((s) => Math.hypot(s.positionM.x - listener.x, s.positionM.y - listener.y));
  if (dists.some((d) => !(d >= 0.1))) return null; // Lautsprecher am Hörplatz: keine Richtung
  const far = Math.max(...dists);
  const satellites = sats.map((s, i) => ({
    id: s.id, role: 'satellite' as const, positionM: { ...s.positionM }, outputChannel: null as number | null,
    trimDb: 0, delayMs: 0, polarity: 1 as const,
    wall: wall.get(s.id) ?? 'fixed',
    azimuthDeg: r6(azimuth(s.positionM, listener)),
    distanceM: r6(dists[i]),
    geometricDelayMs: r6((far - dists[i]) / SOUND_SPEED_MPS * 1000),
    theoreticalTrimDb: r6(20 * Math.log10(dists[i] / far)),
  }));
  satellites.sort((a, b) => a.azimuthDeg - b.azimuthDeg || a.id.localeCompare(b.id));
  satellites.forEach((s, i) => { s.outputChannel = i; });
  const n = satellites.length;
  const gaps = satellites.map((s, i) => r6((satellites[(i + 1) % n].azimuthDeg - s.azimuthDeg + 360) % 360));
  const subwoofers: SpatialSpeakerV2[] = subsIn.slice(0, SPATIAL_MAX_SUBS).map((s) => ({
    id: s.id, role: 'subwoofer', positionM: { ...s.positionM }, outputChannel: null,
    trimDb: 0, delayMs: 0, polarity: 1,
  }));
  const plan = {
    room: { widthM: setup.widthM, depthM: setup.depthM }, listenerM: { ...listener },
    satellites, subwoofers, angularGapsDeg: gaps, maxAngularGapDeg: Math.max(...gaps),
    totalRequiredOutputs: n + subwoofers.length, measurementRequired: true,
    panLaw: normalizePanLaw(setup.panLaw),
  } as ClubPlan;
  const speakerIds = satellites.map((s) => s.id);
  const channelOf: Record<string, number> = {};
  speakerIds.forEach((id, i) => { channelOf[id] = i; });
  const solo = setup.soloId && channelOf[setup.soloId] !== undefined ? setup.soloId : null;
  const channelGains = speakerIds.map((id) =>
    setup.muted[id] === true ? 0 : solo ? (id === solo ? SOLO_GAIN_CAP : 0) : 1);
  const anyMapped = Object.values(setup.deviceMap).some((v) => v !== null && v !== undefined);
  const deviceChannels = speakerIds.map((id) => setup.deviceMap[id] ?? null);
  const key = JSON.stringify([setup.widthM, setup.depthM, n, plan.panLaw,
    satellites.map((s) => [s.id, s.positionM.x, s.positionM.y]),
    subwoofers.map((s) => [s.id, s.positionM.x, s.positionM.y])]);
  return {
    plan, key, count: n as SpatialClubCount, speakerIds, channelOf, channelGains,
    muted: channelGains.map((g) => g === 0),
    unassigned: deviceChannels.map((d) => anyMapped && d === null),
    deviceChannels,
  };
}

/** Schlüssel nur für Mute/Solo/Zuordnung/deviceMap (Statuswechsel ohne Planwechsel). */
export function roomMonitorStatusKey(p: RoomMonitorPlan): string {
  return JSON.stringify([p.channelGains, p.unassigned, p.deviceChannels]);
}
