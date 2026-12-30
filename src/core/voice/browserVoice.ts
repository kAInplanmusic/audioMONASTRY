/**
 * Browser-Stimme als Ersatz ohne KI-Server: voiceMONK-Stimme und Vortragsart werden auf
 * Tonhöhe, Tempo und eine passende installierte Stimme abgebildet. Spricht direkt, ohne Datei.
 */
interface Character { pitch: number; rate: number; female: boolean | null }

const CHARACTERS: Record<string, Character> = {
  FEMALE_ROBOTIC: { pitch: 1.3, rate: 0.9, female: true },
  MALE_GRITTY: { pitch: 0.6, rate: 0.95, female: false },
  ETHEREAL_CHOIR: { pitch: 1.6, rate: 0.8, female: true },
  DISTORTED_DEMON: { pitch: 0.1, rate: 0.75, female: false },
  AI_NEWSCASTER: { pitch: 1, rate: 1.05, female: null },
};
const STYLES: Record<string, { pitch: number; rate: number }> = {
  SPOKEN: { pitch: 0, rate: 1 },
  CHANT: { pitch: -0.1, rate: 0.85 },
  SINGING: { pitch: 0.2, rate: 0.7 },
};
const FEMALE = /female|frau|anna|petra|katja|hedda|marlene|vicki|samantha|zira|susan|karen|moira|tessa|victoria|google (deutsch|us english)/i;
const MALE = /\bmale|mann|markus|stefan|conrad|hans|yannick|daniel|david|mark|alex|fred|george|james/i;

export const languageOf = (text: string): 'de' | 'en' =>
  /[äöüß]|\b(der|die|das|und|ich|ist|nicht|du|wir|ein|eine|mit|auf|für)\b/i.test(text) ? 'de' : 'en';

/** Passende installierte Stimme: erst Sprache des Textes, darin das Geschlecht der gewählten Stimme. */
export function pickBrowserVoice(voices: readonly SpeechSynthesisVoice[], text: string, preset: string): SpeechSynthesisVoice | null {
  const lang = languageOf(text), female = CHARACTERS[preset]?.female ?? null;
  const spoken = voices.filter((v) => v.lang.toLowerCase().startsWith(lang));
  const pool = spoken.length ? spoken : voices;
  const isFemale = (v: SpeechSynthesisVoice) => (FEMALE.test(v.name) ? true : MALE.test(v.name) ? false : null);
  return (female === null ? undefined : pool.find((v) => isFemale(v) === female)) ?? pool[0] ?? null;
}

/** Spricht sofort; löst auf, wenn fertig gesprochen, `false` = nichts gesprochen. */
export function speakInBrowser(text: string, preset: string, style: string): Promise<boolean> {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return Promise.resolve(false);
  const synth = window.speechSynthesis;
  const character = CHARACTERS[preset] ?? CHARACTERS.AI_NEWSCASTER, delivery = STYLES[style] ?? STYLES.SPOKEN;
  return new Promise((resolve) => {
    const utter = new SpeechSynthesisUtterance(text);
    const voice = pickBrowserVoice(synth.getVoices(), text, preset);
    if (voice) utter.voice = voice;
    utter.lang = voice?.lang ?? (languageOf(text) === 'de' ? 'de-DE' : 'en-US');
    utter.pitch = Math.max(0, Math.min(2, character.pitch + delivery.pitch));
    utter.rate = character.rate * delivery.rate;
    utter.onend = () => resolve(true);
    utter.onerror = () => resolve(false);
    synth.cancel();
    synth.speak(utter);
  });
}
