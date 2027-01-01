import { describe, expect, it } from 'vitest';
import { hasAudioMagic } from '../server/routes/uploadRoutes';

describe('Upload Magic-Bytes', () => {
  it('erkennt WAV, FLAC, Ogg, MP3, MIDI und lehnt HTML ab', () => {
    const wav = Buffer.alloc(12);
    wav.write('RIFF', 0); wav.write('WAVE', 8);
    expect(hasAudioMagic(wav)).toBe(true);
    expect(hasAudioMagic(Buffer.from('fLaC....'))).toBe(true);
    expect(hasAudioMagic(Buffer.from('OggS....'))).toBe(true);
    expect(hasAudioMagic(Buffer.from('ID3.....'))).toBe(true);
    expect(hasAudioMagic(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe(true);
    expect(hasAudioMagic(Buffer.from('MThd'))).toBe(true);
    expect(hasAudioMagic(Buffer.from('<html>not audio</html>'))).toBe(false);
    expect(hasAudioMagic(Buffer.alloc(0))).toBe(false);
  });
});
