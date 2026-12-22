/**
 * Blindsatz der KI-Simulation: nach der Abstimmung geschrieben und nie zum Nachstellen benutzt.
 * Wer hier Fehler „repariert“, muss einen neuen Blindsatz schreiben, sonst misst er sich selbst.
 */
import type { FreeformCase } from './freeformEvalSet';
const c = (pluginId: string, command: string) => ({ pluginId, command });

export const BLIND_EVAL_SET: readonly FreeformCase[] = [
  { task: 'Starte mal den Track', expected: [c('transport', 'play')] },
  { task: 'Okay, abfahrt', expected: [c('transport', 'play')] },
  { task: 'Cut the playback', expected: [c('transport', 'stop')] },
  { task: 'Mach Schluss mit der Musik', expected: [c('transport', 'stop')] },
  { task: 'Wir brauchen 140 BPM', expected: [c('transport', 'set_tempo(140)')] },
  { task: 'Drop the tempo to 90', expected: [c('transport', 'set_tempo(90)')] },
  { task: 'Tempo runter auf hundertzwanzig', expected: [c('transport', 'set_tempo(120)')] },
  { task: 'Summe auf minus sechs dB stellen', expected: [c('mixer', 'gain(-6)')] },
  { task: 'Volume to -10 dB please', expected: [c('mixer', 'gain(-10)')] },
  { task: 'Main in acht Sekunden reinfaden', expected: [c('mixer', 'fade_in_main(8)')] },
  { task: 'Zeig mir Kanal 7', expected: [c('mixer', 'channel(7)')] },
  { task: 'Da fehlt untenrum Bass', expected: [c('eq', 'shift_gain(1-3, 2)')] },
  { task: 'Bitte die Mitten etwas absenken', expected: [c('eq', 'shift_gain(5-8, -1)')] },
  { task: 'More treble', expected: [c('eq', 'shift_gain(10-12, 2)')] },
  { task: 'Too much bass', expected: [c('eq', 'shift_gain(1-3, -2)')] },
  { task: 'Leg einen Breakbeat drunter', expected: [c('syntisampler', 'pattern_break')] },
  { task: 'Kick straight on every beat', expected: [c('syntisampler', 'pattern_four')] },
  { task: 'Ein zufälliger Drumbeat wäre gut', expected: [c('drumsampler', 'pattern_random')] },
  { task: 'Switch the drums to the 707 kit', expected: [c('drumsampler', 'kit(707)')] },
  { task: 'Such mir eine fette Techno-Kick', expected: [c('biblio', 'search(fette techno-kick)')] },
  { task: 'Look for vinyl crackle', expected: [c('biblio', 'search(vinyl crackle)')] },
  { task: 'Trenn die Vocals vom Beat', expected: [c('stem', 'separate')] },
  { task: 'Give me the individual stems of this track', expected: [c('stem', 'separate')] },
  { task: 'Schneide die Session mit', expected: [c('record', 'start')] },
  { task: 'Finish recording', expected: [c('record', 'stop')] },
  { task: 'Läuft die Aufnahme noch?', expected: [c('record', 'status')] },
  { task: 'Komponiere einen düsteren Techno-Track', expected: [c('song', 'generate(düsteren Techno-Track)')] },
  { task: 'Say: welcome to the monastery', expected: [c('voice', 'speak(welcome to the monastery)')] },
  { task: 'Bibliothek neu abgleichen', expected: [c('biblio', 'sync')] },
  { task: 'Tempo 130 und dann abspielen', expected: [c('transport', 'set_tempo(130)'), c('transport', 'play')] },
  { task: 'Wer hat die Fußball-WM gewonnen?', expected: null },
  { task: 'Kannst du mir bei der Steuer helfen', expected: null },
  { task: 'Nicht aufnehmen!', expected: null },
  { task: 'Dreh auf', expected: null },
  { task: 'Schalte das Licht aus', expected: null },
  { task: 'Schick meiner Freundin eine Nachricht', expected: null },
  { task: 'I love this melody', expected: null },
  { task: 'Kanal 99', expected: null },
  { task: 'Mixer auf 40 dB', expected: null },
  { task: 'Was kostet ein Mischpult?', expected: null },
];
