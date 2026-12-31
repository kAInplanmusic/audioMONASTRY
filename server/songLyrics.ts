/**
 * songMONK: aus einer Beschreibung einen Liedtext und eine Stilzeile schreiben (Betreiber 2026-12-31).
 * YuE2 singt den Text wörtlich; ohne eigenen Text schreibt ihn das Sprachmodell. Es gibt keinen Ersatztext:
 * antwortet das Modell nicht brauchbar, scheitert der Auftrag im Klartext, bevor die Song-Karte rechnet.
 */
import { llmRouter } from '../src/core/ai/LlmRouter';
import { parseLlmJsonObject } from '../src/core/ai/llmJson';
import { MAX_SONG_TEXT_CHARS } from '../shared/songText';

const SECTION = /^\s*\[(?:intro|verse|pre-chorus|chorus|bridge|solo|interlude|outro)\]\s*$/im;

export interface SongWords { style: string; lyrics: string }

/** Liedtext säubern: Zeilenumbrüche bleiben, denn sie trennen Zeilen und Abschnitte. */
export function cleanLyrics(raw: unknown): string {
  return String(raw ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ')
    .replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_SONG_TEXT_CHARS);
}

/** Eigener Text ohne Abschnittsmarken wird eine Strophe; Marken wie [Verse] bleiben. */
export function sectionedLyrics(lyrics: string): string {
  return /^\s*\[[a-z -]+\]/i.test(lyrics) ? lyrics : `[verse]\n${lyrics}`;
}

function structure(seconds: number): string {
  if (seconds <= 45) return 'one [verse] and one [chorus], four short lines each';
  if (seconds <= 75) return '[intro], [verse], [chorus], [outro], with four lines per verse and chorus';
  if (seconds <= 105) return '[intro], [verse], [chorus], [verse], [chorus], [outro], with four lines per verse and chorus';
  return '[intro], [verse], [chorus], [solo], [verse], [chorus], [outro], with four lines per verse and chorus';
}

export async function writeSongWords(
  request: { description: string; instructions: string; style: string; bpm: number; seconds: number },
  signal: AbortSignal,
  complete: typeof llmRouter.complete = (req) => llmRouter.complete(req),
): Promise<SongWords | null> {
  const { description, instructions, style, bpm, seconds } = request;
  const completion = await complete({
    complexity: 'moderate', maxTokens: 1600, temperature: 0.9, signal,
    prompt: 'You are a songwriter. Write original lyrics and a style line for a music model.\n'
      + `The user's wishes for the song: ${JSON.stringify({ description, wishesForTheLyrics: instructions || undefined, style, bpm: bpm || undefined })}\n`
      + `Length: about ${seconds} seconds. Structure: ${structure(seconds)}. `
      + 'Every section starts with its tag in square brackets on its own line; [intro], [solo] and [outro] have no lines.\n'
      + 'Language of the lyrics: the one the wishes ask for, otherwise English. Never quote existing songs.\n'
      + 'Style line: English, comma separated, at most 300 characters: genre, instruments, vocals, mood, tempo. '
      + 'Describe named artists by their sound and never write their names.\n'
      + 'Answer with JSON only: {"style": string, "lyrics": string}, line breaks inside lyrics as \\n.',
  });
  const answer = parseLlmJsonObject(completion.text);
  const lyrics = cleanLyrics(answer?.lyrics);
  const line = String(answer?.style ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);
  // Mindestens eine Marke und gesungene Zeilen, sonst sänge die Karte Unsinn.
  const sung = lyrics.split('\n').filter((row) => row.trim() && !row.trim().startsWith('['));
  return SECTION.test(lyrics) && sung.length >= 4 && line ? { style: line, lyrics } : null;
}
