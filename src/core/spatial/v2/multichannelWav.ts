/**
 * spatialMONK · Mehrkanal-WAV als ADM-BWF (TODO 5.3 Export, SP-P3-01).
 *
 * 24-Bit-PCM, WAVE_FORMAT_EXTENSIBLE ohne Lautsprechermaske (diskrete Kanäle).
 * Die Chunks `chna` und `axml` (ITU-R BS.2076) beschreiben jeden Kanal als
 * „DirectSpeakers“ mit seinem Winkel, damit andere Programme die Datei zuordnen
 * können. Der Ton kommt in Stücken, damit lange Aufnahmen nicht zweimal im
 * Speicher liegen.
 */
export interface WavSpeaker {
  /** SAT01.. / SUB01.. */
  label: string;
  role: 'satellite' | 'subwoofer';
  /** 0..360°, 0° vorn, 90° rechts (Hausregel). */
  azimuthDeg: number;
  distanceM: number;
}
const BYTES = 3;
const FULL = 0x800000;
const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** Planar → verschränkte 24-Bit-Samples (gerundet, begrenzt, NaN → 0). */
export function interleave24(channels: readonly Float32Array[], frames = channels[0]?.length ?? 0): Uint8Array<ArrayBuffer> {
  const n = channels.length;
  const out = new Uint8Array(frames * n * BYTES);
  for (let c = 0; c < n; c++) {
    const src = channels[c];
    for (let i = 0, o = c * BYTES; i < frames; i++, o += n * BYTES) {
      const x = src[i];
      const v = x === x ? Math.max(-FULL, Math.min(FULL - 1, Math.round(x * FULL))) : 0;
      out[o] = v & 0xff; out[o + 1] = (v >> 8) & 0xff; out[o + 2] = (v >> 16) & 0xff;
    }
  }
  return out;
}

const admTime = (seconds: number) => {
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60, s = seconds % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s.toFixed(5).padStart(8, '0')}`;
};

/** ADM-Beschreibung (BS.2076): ein eigenes Pack mit einem Kanal je Lautsprecher. */
export function admXml(speakers: readonly WavSpeaker[], sampleRate: number, frames: number, programme: string): string {
  const far = Math.max(...speakers.map((s) => s.distanceM), 1e-6);
  const id = (i: number) => hex4(0x1001 + i);
  const uid = (i: number) => (i + 1).toString(16).toUpperCase().padStart(8, '0');
  const end = admTime(frames / sampleRate);
  const each = (f: (s: WavSpeaker, i: number) => string) => speakers.map(f).join('');
  return `<?xml version="1.0" encoding="UTF-8"?>
<ebuCoreMain xmlns="urn:ebu:metadata-schema:ebuCore_2014"><coreMetadata><format><audioFormatExtended version="ITU-R_BS.2076-2">
<audioProgramme audioProgrammeID="APR_1001" audioProgrammeName="${xml(programme)}" start="00:00:00.00000" end="${end}"><audioContentIDRef>ACO_1001</audioContentIDRef></audioProgramme>
<audioContent audioContentID="ACO_1001" audioContentName="${xml(programme)}"><audioObjectIDRef>AO_1001</audioObjectIDRef></audioContent>
<audioObject audioObjectID="AO_1001" audioObjectName="${xml(programme)}" start="00:00:00.00000" duration="${end}"><audioPackFormatIDRef>AP_00011001</audioPackFormatIDRef>${each((_, i) => `<audioTrackUIDRef>ATU_${uid(i)}</audioTrackUIDRef>`)}</audioObject>
<audioPackFormat audioPackFormatID="AP_00011001" audioPackFormatName="spatialMONK" typeLabel="0001" typeDefinition="DirectSpeakers">${each((_, i) => `<audioChannelFormatIDRef>AC_0001${id(i)}</audioChannelFormatIDRef>`)}</audioPackFormat>
${each((s, i) => {
    // ADM zählt den Winkel nach links positiv, das Haus nach rechts.
    const az = ((540 - s.azimuthDeg) % 360) - 180;
    return `<audioChannelFormat audioChannelFormatID="AC_0001${id(i)}" audioChannelFormatName="${xml(s.label)}" typeLabel="0001" typeDefinition="DirectSpeakers">${
      s.role === 'subwoofer' ? '<frequency typeDefinition="lowPass">120</frequency>' : ''
    }<audioBlockFormat audioBlockFormatID="AB_0001${id(i)}_00000001"><speakerLabel>${xml(s.label)}</speakerLabel><position coordinate="azimuth">${az.toFixed(3)}</position><position coordinate="elevation">0.0</position><position coordinate="distance">${(s.distanceM / far).toFixed(4)}</position></audioBlockFormat></audioChannelFormat>
<audioStreamFormat audioStreamFormatID="AS_0001${id(i)}" audioStreamFormatName="PCM_${xml(s.label)}" formatLabel="0001" formatDefinition="PCM"><audioChannelFormatIDRef>AC_0001${id(i)}</audioChannelFormatIDRef><audioTrackFormatIDRef>AT_0001${id(i)}_01</audioTrackFormatIDRef></audioStreamFormat>
<audioTrackFormat audioTrackFormatID="AT_0001${id(i)}_01" audioTrackFormatName="PCM_${xml(s.label)}" formatLabel="0001" formatDefinition="PCM"><audioStreamFormatIDRef>AS_0001${id(i)}</audioStreamFormatIDRef></audioTrackFormat>
<audioTrackUID UID="ATU_${uid(i)}" sampleRate="${sampleRate}" bitDepth="24"><audioTrackFormatIDRef>AT_0001${id(i)}_01</audioTrackFormatIDRef><audioPackFormatIDRef>AP_00011001</audioPackFormatIDRef></audioTrackUID>
`;
  })}</audioFormatExtended></format></coreMetadata></ebuCoreMain>
`;
}

/** Fertige Datei aus verschränkten 24-Bit-Stücken (`interleave24`). */
export function multichannelWavBlob(chunks: readonly Uint8Array<ArrayBuffer>[], speakers: readonly WavSpeaker[],
  sampleRate: number, programme = 'spatialMONK'): Blob {
  const n = speakers.length;
  if (n < 1 || n > 64) throw new RangeError('Invalid channel count');
  const align = n * BYTES;
  const dataBytes = chunks.reduce((s, c) => s + c.byteLength, 0);
  if (dataBytes % align) throw new RangeError('Incomplete audio frame');
  const axml = new TextEncoder().encode(admXml(speakers, sampleRate, dataBytes / align, programme));
  const pad = (len: number) => len + (len & 1);
  const chnaBytes = 4 + 40 * n;
  const head = 12 + 8 + 40 + 8 + chnaBytes + 8 + pad(axml.length) + 8;
  const total = head - 8 + pad(dataBytes);
  if (total > 0xffffffff) throw new RangeError('WAV larger than 4 GiB');
  const bytes = new Uint8Array(head), v = new DataView(bytes.buffer);
  let o = 0;
  const text = (s: string) => { for (let i = 0; i < s.length; i++) bytes[o++] = s.charCodeAt(i); };
  const u16 = (x: number) => { v.setUint16(o, x, true); o += 2; };
  const u32 = (x: number) => { v.setUint32(o, x, true); o += 4; };
  text('RIFF'); u32(total); text('WAVE');
  text('fmt '); u32(40); u16(0xfffe); u16(n); u32(sampleRate); u32(sampleRate * align); u16(align); u16(BYTES * 8);
  u16(22); u16(BYTES * 8); u32(0);
  // KSDATAFORMAT_SUBTYPE_PCM
  for (const b of [1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71]) bytes[o++] = b;
  text('chna'); u32(chnaBytes); u16(n); u16(n);
  speakers.forEach((_, i) => {
    u16(i + 1);
    text(`ATU_${(i + 1).toString(16).toUpperCase().padStart(8, '0')}`);
    text(`AT_0001${hex4(0x1001 + i)}_01`);
    text('AP_00011001'); o++;
  });
  text('axml'); u32(axml.length); bytes.set(axml, o); o += pad(axml.length);
  text('data'); u32(dataBytes);
  return new Blob([bytes, ...chunks, ...(dataBytes & 1 ? [new Uint8Array(1)] : [])], { type: 'audio/wav' });
}
