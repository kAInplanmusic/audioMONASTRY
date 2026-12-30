import { expect, it } from 'vitest';
import { pickBrowserVoice } from '../src/core/voice/browserVoice';

const v = (name: string, lang: string) => ({ name, lang }) as SpeechSynthesisVoice;
const voices = [v('Alex', 'en-US'), v('Samantha', 'en-US'), v('Anna', 'de-DE'), v('Markus', 'de-DE')];

it('Browser-Stimme: Sprache des Textes, dann das Geschlecht der gewählten Stimme', () => {
  expect(pickBrowserVoice(voices, 'Are you ready?', 'FEMALE_ROBOTIC')?.name).toBe('Samantha');
  expect(pickBrowserVoice(voices, 'Are you ready?', 'MALE_GRITTY')?.name).toBe('Alex');
  expect(pickBrowserVoice(voices, 'Seid ihr bereit für die Nacht?', 'DISTORTED_DEMON')?.name).toBe('Markus');
  expect(pickBrowserVoice(voices, 'Seid ihr bereit für die Nacht?', 'ETHEREAL_CHOIR')?.name).toBe('Anna');
  expect(pickBrowserVoice([v('Kyoko', 'ja-JP')], 'Hello', 'MALE_GRITTY')?.name).toBe('Kyoko');
  expect(pickBrowserVoice([], 'Hello', 'MALE_GRITTY')).toBeNull();
});
