/**
 * SysEx vollständig: Rahmen, Hersteller, Universal, Identity.
 * F0 … F7 ohne die Rahmenbytes.
 */

export interface SysExFrame {
  manufacturer: number[];
  device: number;
  command: number;
  payload: number[];
  universal: boolean;
}

const UNIVERSAL = new Set([0x7e, 0x7f]);

export function parseSysEx(data: number[]): SysExFrame | null {
  if (!data.length) return null;
  const id = data[0];
  const three = id === 0x00;
  const manufacturer = three ? data.slice(0, 3) : [id];
  const rest = data.slice(manufacturer.length);
  if (rest.length < 2) return null;
  return {
    manufacturer,
    device: rest[0],
    command: rest[1],
    payload: rest.slice(2),
    universal: UNIVERSAL.has(id),
  };
}

/** Identity Reply: F0 7E <dev> 06 02 … */
export function isIdentityReply(frame: SysExFrame): boolean {
  return frame.universal && frame.command === 0x02;
}

export function identityRequest(device = 0x7f): number[] {
  return [0xf0, 0x7e, device & 0x7f, 0x06, 0x01, 0xf7];
}

/** Adresse fürs Mapping: Hersteller + Befehl. */
export function sysexAddress(frame: SysExFrame): string {
  const id = frame.manufacturer.map((n) => n.toString(16)).join('.');
  return `sysex:${id}:${frame.command}`;
}

export interface DeviceIdentity {
  manufacturer: number[];
  family: number;
  model: number;
  version: number[];
}

/** Identity Reply: 7E <dev> 06 02 <id…> <fam lsb msb> <model lsb msb> <ver 4>. */
export function parseIdentity(frame: SysExFrame): DeviceIdentity | null {
  if (!isIdentityReply(frame) || frame.payload.length < 9) return null;
  const three = frame.payload[0] === 0;
  const idLen = three ? 3 : 1;
  const id = frame.payload.slice(0, idLen);
  const rest = frame.payload.slice(idLen);
  if (rest.length < 8) return null;
  return {
    manufacturer: id,
    family: rest[0] | (rest[1] << 7),
    model: rest[2] | (rest[3] << 7),
    version: rest.slice(4, 8),
  };
}

export function identityLabel(id: DeviceIdentity): string {
  const man = id.manufacturer.map((n) => n.toString(16)).join('.');
  const ver = id.version.join('.');
  return `${man} fam ${id.family} model ${id.model} v${ver}`;
}
