/** Eigene Lieder in die gemeinsame Titelliste laden (Server: `kind=music`). */
import { parseFileName } from './quickImport';
import { validateAudioFile } from '../../utils/sampleUpload';
import { uploadFileInChunks } from '../../utils/chunkedUpload';
import type { MusicTrack } from '../../data/musicLibrary';

export const SONG_MAX_MB = 100;
export const SONG_ACCEPT = '.mp3,.wav,.flac,.m4a,.aac,.ogg,.oga,.opus,.weba,.aiff,.aif,audio/*';

/** Länge aus den Kopfdaten der Datei; 0 = unbekannt. */
function readDuration(file: File): Promise<number> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file), audio = new Audio();
    const done = (v: number) => { clearTimeout(timer); audio.removeAttribute('src'); URL.revokeObjectURL(url); resolve(Number.isFinite(v) && v > 0 ? v : 0); };
    const timer = setTimeout(() => done(0), 8000);
    audio.preload = 'metadata';
    audio.onloadedmetadata = () => done(audio.duration);
    audio.onerror = () => done(0);
    audio.src = url;
  });
}

export async function uploadSong(file: File, onProgress?: (percent: number) => void): Promise<MusicTrack> {
  const valid = validateAudioFile(file.name, file.type);
  if (!valid.ok) throw new Error(valid.error ?? 'Kein Audio-Format.');
  if (file.size > SONG_MAX_MB * 1024 * 1024) throw new Error(`Zu groß (${Math.round(file.size / 1048576)} MB, höchstens ${SONG_MAX_MB} MB).`);
  const { artist, title } = parseFileName(file.name);
  const duration = await readDuration(file);
  const data = await uploadFileInChunks(file, {
    kind: 'music',
    fields: { kind: 'music', name: title || file.name, artist, ...(duration ? { duration: String(Math.round(duration * 10) / 10) } : {}) },
    onProgress: (p) => onProgress?.(p.percent),
  }) as { status?: string; track?: MusicTrack; message?: string };
  if (data.status !== 'ok' || !data.track?.url) throw new Error(data.message || 'Der Server hat das Lied nicht angenommen.');
  return data.track;
}
