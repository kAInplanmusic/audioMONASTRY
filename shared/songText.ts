/**
 * songMONK, zweites Feld „Text oder Anweisungen“ (Betreiber 2026-12-31, ähnlich wie bei Suno):
 * mit Abschnittsmarke wie [Verse] oder ab vier Zeilen ist es ein fertiger Liedtext und wird wörtlich gesungen,
 * sonst eine Anweisung, nach der die KI den Text schreibt.
 */
export const MAX_SONG_TEXT_CHARS = 6000;

export function isSongLyrics(text: string): boolean {
  if (/^\s*\[[a-z][a-z0-9 -]*\]/im.test(text)) return true;
  return text.split('\n').filter((line) => line.trim()).length >= 4;
}
