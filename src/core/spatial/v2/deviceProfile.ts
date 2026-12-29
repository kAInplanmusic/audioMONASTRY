/**
 * spatialMONK · Ausgabegeräte und ihre Profile (TODO 5.4), reine Logik.
 *
 * Kette: Lautsprecher → logischer Kanal → Anschluss am Gerät.
 * Der logische Kanal heißt fest SAT01..SAT32 / SUB01..SUB02 (`virtualSpatialOutputLayout`)
 * und hängt an keinem Gerät. Erst das Profil legt ihn auf einen Anschluss. Ein Gerätewechsel
 * ändert deshalb weder Raum, Quellen noch Renderer, nur das gewählte Profil.
 *
 * Die Profile liegen im Session-Stand des Raums (`room.output`), nie auf dem Gerät.
 */
import { SPATIAL_CLUB_COUNTS } from './clubPlanner';

export const DEVICE_SAMPLE_RATES = [44100, 48000, 96000] as const;
export type DeviceSampleRate = typeof DEVICE_SAMPLE_RATES[number];
const MAX_PROFILES = 16;
const MAX_PORTS = 256;
const KEY_PATTERN = /^out-[a-z0-9-]{1,56}$/;
const CHANNEL_PATTERN = /^(SAT(0[1-9]|[12]\d|3[0-2])|SUB0[12])$/;

export interface SpatialDevicePort {
  /** Nullbasierter Anschluss am Gerät. */
  port: number;
  /** Per Testton am richtigen Lautsprecher gehört und bestätigt. */
  confirmed: boolean;
}
/** Gemessene Korrektur eines Kanals. Pegel nur leiser, nie lauter. */
export interface SpeakerCorrection { trimDb: number; delayMs: number; polarity: 1 | -1 }
export const CORRECTION_MIN_TRIM_DB = -12;
export const CORRECTION_MAX_DELAY_MS = 30;
export interface SpatialCalibration {
  /** A/B: aus = Gerät ohne Korrektur, Werte bleiben erhalten. */
  enabled: boolean;
  channels: Record<string, SpeakerCorrection>;
}
export interface SpatialDeviceProfile {
  label: string;
  sampleRate: DeviceSampleRate;
  /** Je logischem Kanal; fehlt = nicht zugeordnet. */
  ports: Record<string, SpatialDevicePort>;
  /** Bestätigte Einmessung; fehlt = nicht eingemessen. */
  calibration?: SpatialCalibration;
}
export interface SpatialOutputDevices {
  /** Gewähltes Gerät; `null` = virtueller Ausgang. */
  activeKey: string | null;
  profiles: Record<string, SpatialDeviceProfile>;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const validPort = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) < MAX_PORTS;

/** SAT01..SATnn, danach SUB01..; Reihenfolge = Kanalreihenfolge eines Ausgangsblocks. */
export function logicalChannelIds(satellites: number, subs: number): string[] {
  if (!(SPATIAL_CLUB_COUNTS as readonly number[]).includes(satellites) || ![0, 1, 2].includes(subs)) throw new RangeError('Invalid channel layout');
  const id = (name: string) => (_: unknown, i: number) => `${name}${String(i + 1).padStart(2, '0')}`;
  return [...Array.from({ length: satellites }, id('SAT')), ...Array.from({ length: subs }, id('SUB'))];
}

const clamp = (v: unknown, lo: number, hi: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0);

function normalizeCalibration(raw: unknown): SpatialCalibration | null {
  if (!isObj(raw) || !isObj(raw.channels)) return null;
  const channels: Record<string, SpeakerCorrection> = {};
  for (const [channel, v] of Object.entries(raw.channels))
    if (CHANNEL_PATTERN.test(channel) && isObj(v)) channels[channel] = { trimDb: clamp(v.trimDb, CORRECTION_MIN_TRIM_DB, 0),
      delayMs: clamp(v.delayMs, 0, CORRECTION_MAX_DELAY_MS), polarity: v.polarity === -1 ? -1 : 1 };
  return Object.keys(channels).length ? { enabled: raw.enabled === true, channels } : null;
}

/** Gespeicherten Stand prüfen; Unbrauchbares fällt weg. `null` = nichts gespeichert. */
export function normalizeOutputDevices(raw: unknown): SpatialOutputDevices | null {
  if (!isObj(raw) || !isObj(raw.profiles)) return null;
  const profiles: Record<string, SpatialDeviceProfile> = {};
  for (const [key, p] of Object.entries(raw.profiles).slice(0, MAX_PROFILES)) {
    if (!KEY_PATTERN.test(key) || !isObj(p) || typeof p.label !== 'string' || !isObj(p.ports)) continue;
    const ports: Record<string, SpatialDevicePort> = {};
    for (const [channel, v] of Object.entries(p.ports))
      if (CHANNEL_PATTERN.test(channel) && isObj(v) && validPort(v.port)) ports[channel] = { port: v.port, confirmed: v.confirmed === true };
    const calibration = normalizeCalibration(p.calibration);
    profiles[key] = {
      label: p.label.slice(0, 120),
      sampleRate: DEVICE_SAMPLE_RATES.find((r) => r === p.sampleRate) ?? 48000,
      ports,
      ...(calibration ? { calibration } : {}),
    };
  }
  const active = typeof raw.activeKey === 'string' && profiles[raw.activeKey] ? raw.activeKey : null;
  return { activeKey: active, profiles };
}

export interface SpatialOutputDevice { key: string; label: string; deviceId: string; /** Grund, warum das Gerät nicht wählbar ist. */ blocked: string | null }

/**
 * Browser-Geräteliste → wählbare Geräte. Der Profilschlüssel kommt aus dem Namen, weil die
 * `deviceId` je Browser anders ist. Ohne Namen oder bei zwei gleichen Namen wäre die
 * Zuordnung geraten: solche Geräte sind sichtbar, aber gesperrt.
 */
export function listSpatialOutputDevices(devices: readonly { kind: string; deviceId: string; label: string }[]): SpatialOutputDevice[] {
  const outputs = devices.filter((d) => d.kind === 'audiooutput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const list = outputs.map((d) => {
    const slug = d.label.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 56).replace(/-$/, '');
    return { key: slug ? `out-${slug}` : '', label: d.label, deviceId: d.deviceId };
  });
  return list.map((d) => ({ ...d,
    label: d.label || 'Gerät ohne Namen',
    blocked: !d.key ? 'Name nicht lesbar (Audio-Berechtigung im Browser fehlt)'
      : list.filter((o) => o.key === d.key).length > 1 ? 'zwei Geräte mit gleichem Namen' : null }));
}

const EMPTY: SpatialOutputDevices = { activeKey: null, profiles: {} };

/** Gerät wählen (`null` = virtuell). Ein bekanntes Gerät bringt sein Profil mit. */
export function selectOutputDevice(state: SpatialOutputDevices | undefined, device: { key: string; label: string } | null): SpatialOutputDevices {
  const old = state ?? EMPTY;
  if (!device) return { ...old, activeKey: null };
  if (!KEY_PATTERN.test(device.key)) return old;
  if (old.profiles[device.key]) return { ...old, activeKey: device.key };
  if (Object.keys(old.profiles).length >= MAX_PROFILES) return old;
  return { activeKey: device.key,
    profiles: { ...old.profiles, [device.key]: { label: device.label.slice(0, 120), sampleRate: 48000, ports: {} } } };
}

export function removeOutputProfile(state: SpatialOutputDevices, key: string): SpatialOutputDevices {
  const profiles = { ...state.profiles };
  delete profiles[key];
  return { activeKey: state.activeKey === key ? null : state.activeKey, profiles };
}

const patchActive = (state: SpatialOutputDevices, change: (p: SpatialDeviceProfile) => SpatialDeviceProfile): SpatialOutputDevices => {
  const profile = state.activeKey ? state.profiles[state.activeKey] : undefined;
  return profile ? { ...state, profiles: { ...state.profiles, [state.activeKey!]: change(profile) } } : state;
};

export const setDeviceRate = (state: SpatialOutputDevices, sampleRate: DeviceSampleRate): SpatialOutputDevices =>
  patchActive(state, (p) => ({ ...p, sampleRate }));

/** Einmessung speichern oder verwerfen (`null`). */
export const setCalibration = (state: SpatialOutputDevices, calibration: SpatialCalibration | null): SpatialOutputDevices =>
  patchActive(state, ({ calibration: _old, ...p }) => (calibration ? { ...p, calibration } : p));

/** Anschluss setzen (`null` = lösen). Ein geänderter Anschluss muss neu getestet und eingemessen werden. */
export function setDevicePort(state: SpatialOutputDevices, channel: string, port: number | null): SpatialOutputDevices {
  if (!CHANNEL_PATTERN.test(channel) || (port !== null && !validPort(port))) return state;
  return patchActive(state, (p) => {
    if (p.ports[channel]?.port === port) return p;
    const ports = { ...p.ports };
    if (port === null) delete ports[channel]; else ports[channel] = { port, confirmed: false };
    const { calibration: _old, ...rest } = p;
    return { ...rest, ports };
  });
}

/** Alle Kanäle der Reihe nach auf Anschluss 1..n legen. */
export const assignPortsInOrder = (state: SpatialOutputDevices, channels: readonly string[]): SpatialOutputDevices =>
  channels.reduce((s, channel, i) => setDevicePort(s, channel, i),
    patchActive(state, (p) => ({ ...p, ports: Object.fromEntries(Object.entries(p.ports).filter(([c]) => channels.includes(c))) })));

export const confirmDevicePort = (state: SpatialOutputDevices, channel: string, confirmed: boolean): SpatialOutputDevices =>
  patchActive(state, (p) => (p.ports[channel] ? { ...p, ports: { ...p.ports, [channel]: { ...p.ports[channel], confirmed } } } : p));

export interface DeviceProfileStatus { missing: string[]; conflicts: string[]; outOfRange: string[]; unconfirmed: string[]; ready: boolean }

/** Prüft das Profil gegen die gebrauchten Kanäle; `deviceChannels` fehlt, solange das Gerät nicht geprüft ist. */
export function deviceProfileStatus(profile: SpatialDeviceProfile, channels: readonly string[], deviceChannels?: number): DeviceProfileStatus {
  const missing = channels.filter((c) => !profile.ports[c]);
  const mapped = channels.filter((c) => profile.ports[c]);
  const conflicts = mapped.filter((c) => mapped.some((o) => o !== c && profile.ports[o].port === profile.ports[c].port));
  const outOfRange = deviceChannels === undefined ? [] : mapped.filter((c) => profile.ports[c].port >= deviceChannels);
  const unconfirmed = mapped.filter((c) => !profile.ports[c].confirmed);
  return { missing, conflicts, outOfRange, unconfirmed,
    ready: deviceChannels !== undefined && ![missing, conflicts, outOfRange, unconfirmed].some((l) => l.length) };
}
