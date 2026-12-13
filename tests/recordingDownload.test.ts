import { describe, expect, it, vi } from 'vitest';
import {
  downloadRecording,
  parseWav,
  isServerAudioUrl,
  isWavBytes,
  RecordingDownloadError,
  wavFileName,
  type RecordingDownloadDeps,
} from '../src/utils/recordingDownload';
import { encodeWav, encodeWavFromChannels } from '../src/utils/wavEncode';

// ---------------------------------------------------------------------------
// STORE-P1-001: recordMONK-Aufnahme als WAV herunterladen – Audio vom Server,
// keine Gerätekopie als Quelle.
// ---------------------------------------------------------------------------

function deps(body: ArrayBuffer, over: Partial<RecordingDownloadDeps> = {}) {
  const saved: Array<{ blob: Blob; name: string }> = [];
  const d: RecordingDownloadDeps = {
    fetch: vi.fn(async () => new Response(body, { status: 200 })),
    decode: vi.fn(async () => ({
      numberOfChannels: 1,
      sampleRate: 48000,
      length: 4,
      getChannelData: () => new Float32Array([0, 0.5, -0.5, 0]),
    }) as unknown as AudioBuffer),
    save: vi.fn(async (blob: Blob, name: string, _format: string) => {
      saved.push({ blob, name });
      return 'downloaded' as const;
    }),
    ...over,
  };
  return { d, saved };
}

describe('recordMONK – WAV-Download', () => {
  it('nur Server-Adressen sind Quelle', () => {
    expect(isServerAudioUrl('/api/media/uploads/rec-1.wav')).toBe(true);
    expect(isServerAudioUrl('https://cdn.example/x.wav')).toBe(true);
    expect(isServerAudioUrl('blob:http://localhost/abc')).toBe(false);
    expect(isServerAudioUrl('data:audio/wav;base64,AA')).toBe(false);
    expect(isServerAudioUrl(undefined)).toBe(false);
  });

  it('Take noch nicht hochgeladen (blob:) → kein Download', async () => {
    const { d } = deps(new ArrayBuffer(0));
    await expect(downloadRecording('blob:http://x/1', 'a.webm', 'pcm24', d)).rejects.toMatchObject({ code: 'NOT_ON_SERVER' });
    expect(d.fetch).not.toHaveBeenCalled();
  });

  it('WAV im Zielformat läuft bit-identisch durch, ohne Browser-Cache', async () => {
    const wav = encodeWavFromChannels([new Float32Array([0, 0.25, -0.25])], 48000);
    const bytes = await wav.arrayBuffer();
    const { d, saved } = deps(bytes);
    const r = await downloadRecording('/api/media/uploads/rec-1.wav', 'Chain_Bounce_1.wav', 'pcm16', d);
    expect(r).toBe('downloaded');
    expect(d.fetch).toHaveBeenCalledWith('/api/media/uploads/rec-1.wav', { cache: 'no-store' });
    expect(d.decode).not.toHaveBeenCalled();
    expect(saved[0].name).toBe('Chain_Bounce_1.wav');
    expect(new Uint8Array(await saved[0].blob.arrayBuffer())).toEqual(new Uint8Array(bytes));
  });

  it('WebM-Aufnahme wird decodiert und als WAV gespeichert', async () => {
    const webm = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0]).buffer;
    const { d, saved } = deps(webm);
    await downloadRecording('/api/media/uploads/rec-2.wav', 'MASTER_OUT_Take_x.webm', 'pcm24', d);
    expect(d.decode).toHaveBeenCalledTimes(1);
    expect(saved[0].name).toBe('MASTER_OUT_Take_x.wav');
    expect(isWavBytes(new Uint8Array(await saved[0].blob.arrayBuffer()))).toBe(true);
  });

  it('Server-Fehler wird gemeldet', async () => {
    const { d } = deps(new ArrayBuffer(0), { fetch: vi.fn(async () => new Response('', { status: 404 })) });
    const p = downloadRecording('/api/media/uploads/missing.wav', 'x', 'pcm24', d);
    await expect(p).rejects.toBeInstanceOf(RecordingDownloadError);
    await expect(p).rejects.toMatchObject({ code: 'FETCH_FAILED' });
  });

  it('Dateiname immer .wav ohne Pfadanteile', () => {
    expect(wavFileName('../../etc/passwd')).toBe('etc-passwd.wav');
    expect(wavFileName('')).toBe('recordMONK-take.wav');
  });

  it('16-Bit-Take → 24 Bit / 32 Bit Float neu kodiert, Rate bleibt', async () => {
    const bytes = await encodeWavFromChannels([new Float32Array([0, 0.25, -0.25])], 44100).arrayBuffer();
    for (const [fmt, bits] of [['pcm24', 24], ['float32', 32]] as const) {
      const { d, saved } = deps(bytes);
      await downloadRecording('/api/x.wav', 'take', fmt, d);
      const out = new DataView(await saved[0].blob.arrayBuffer());
      expect(out.getUint16(34, true)).toBe(bits);
      expect(out.getUint32(24, true)).toBe(44100);
      expect(d.decode).not.toHaveBeenCalled();
      const p = parseWav(await saved[0].blob.arrayBuffer());
      expect(p?.format).toBe(fmt);
      expect(Math.abs((p?.channels[0][1] ?? 0) - 0.25)).toBeLessThan(1e-4);
    }
  });

  it('Float32-Take ist exakt lesbar (parseWav)', async () => {
    const src = new Float32Array([0.1, -0.7, 1.5]);
    const p = parseWav(await encodeWav([src], 96000, { format: 'float32' }).arrayBuffer());
    expect(p?.format).toBe('float32');
    expect(Array.from(p!.channels[0])).toEqual(Array.from(src));
  });

  it('FLAC: 24-Bit-WAV geht an den Server-Endpunkt, Ergebnis wird als .flac gespeichert', async () => {
    const take = await encodeWav([new Float32Array([0, 0.5])], 48000, { format: 'float32' }).arrayBuffer();
    const posted: Array<{ url: string; init?: RequestInit }> = [];
    const { d, saved } = deps(take, {
      fetch: vi.fn(async (url: string, init?: RequestInit) => {
        posted.push({ url, init });
        if (init?.method === 'POST') return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), { status: 200 });
        return new Response(take, { status: 200 });
      }),
    });
    await downloadRecording('/api/x.wav', 'My Take.wav', 'flac', d);
    const post = posted.find((p) => p.init?.method === 'POST')!;
    expect(post.url).toBe('/api/record/export-flac?name=My-Take');
    const body = new DataView(await (post.init!.body as Blob).arrayBuffer());
    expect(body.getUint16(34, true)).toBe(24);
    expect(saved[0].name).toBe('My-Take.flac');
    expect(new TextDecoder().decode(await saved[0].blob.arrayBuffer())).toBe('fLaC');
  });

  it('FLAC-Serverfehler wird gemeldet', async () => {
    const take = await encodeWavFromChannels([new Float32Array([0])], 48000).arrayBuffer();
    const { d } = deps(take, {
      fetch: vi.fn(async (_u: string, init?: RequestInit) => new Response(init?.method === 'POST' ? '' : take, { status: init?.method === 'POST' ? 503 : 200 })),
    });
    await expect(downloadRecording('/api/x.wav', 'x', 'flac', d)).rejects.toMatchObject({ code: 'FLAC_FAILED' });
  });
});
