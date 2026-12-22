/**
 * Freie Formulierungen für die KI-Simulation, geschrieben VOR der Abstimmung der Beispiele in
 * commandUnderstanding.ts. `expected: null` = darf keinen Befehl auslösen (Frage, fehlender Wert,
 * Verneinung, fachfremd). Ein falscher Befehl im Live-Betrieb ist schlimmer als eine Rückfrage.
 */
import type { ExecutorCommand } from '../../src/core/ai/dawExecutor';

export interface FreeformCase { task: string; expected: ExecutorCommand[] | null }
const c = (pluginId: string, command: string): ExecutorCommand => ({ pluginId, command });

export const FREEFORM_EVAL_SET: readonly FreeformCase[] = [
  { task: 'Leg los', expected: [c('transport', 'play')] },
  { task: 'Lass es laufen', expected: [c('transport', 'play')] },
  { task: 'Mach die Musik aus', expected: [c('transport', 'stop')] },
  { task: 'Halt mal an', expected: [c('transport', 'stop')] },
  { task: 'Geh auf hundertachtundzwanzig BPM', expected: [c('transport', 'set_tempo(128)')] },
  { task: 'Bring us up to 132', expected: [c('transport', 'set_tempo(132)')] },
  { task: 'Geschwindigkeit bitte 95', expected: [c('transport', 'set_tempo(95)')] },
  { task: 'Zieh den Master-Fader auf minus acht Dezibel', expected: [c('mixer', 'gain(-8)')] },
  { task: 'Lautstärke auf -3 dB', expected: [c('mixer', 'gain(-3)')] },
  { task: 'Blende den Main langsam ein, zwölf Sekunden', expected: [c('mixer', 'fade_in_main(12)')] },
  { task: 'Spring auf Kanal vier', expected: [c('mixer', 'channel(4)')] },
  { task: 'Der Bass drückt zu wenig', expected: [c('eq', 'shift_gain(1-3, 2)')] },
  { task: 'Mach den Bass fetter', expected: [c('eq', 'shift_gain(1-3, 2)')] },
  { task: 'Weniger Höhen bitte', expected: [c('eq', 'shift_gain(10-12, -2)')] },
  { task: 'Das klingt zu schrill', expected: [c('eq', 'shift_gain(10-12, -2)')] },
  { task: 'Klingt total dumpf', expected: [c('eq', 'shift_gain(10-12, 2)')] },
  { task: 'Take 3 dB out of the mids', expected: [c('eq', 'shift_gain(5-8, -3)')] },
  { task: 'Bass um vier dB anheben', expected: [c('eq', 'shift_gain(1-3, 4)')] },
  { task: 'Gib mir einen Viertel-Beat, Kick auf jeden Schlag', expected: [c('syntisampler', 'pattern_four')] },
  { task: 'Ich will einen Breakbeat', expected: [c('syntisampler', 'pattern_break')] },
  { task: 'Überrasch mich mit einem Schlagzeug-Rhythmus', expected: [c('drumsampler', 'pattern_random')] },
  { task: 'Gib mir das 909er Kit', expected: [c('drumsampler', 'kit(909)')] },
  { task: 'Find me a dusty snare in the library', expected: [c('biblio', 'search(dusty snare)')] },
  { task: 'Hast du irgendwo eine Triangel?', expected: [c('biblio', 'search(triangel)')] },
  { task: 'Zerleg das Lied in einzelne Spuren', expected: [c('stem', 'separate')] },
  { task: 'Hol den Gesang aus dem Track raus', expected: [c('stem', 'separate')] },
  { task: 'Nimm das jetzt auf', expected: [c('record', 'start')] },
  { task: 'Aufzeichnung beenden', expected: [c('record', 'stop')] },
  { task: 'Schreib mir einen melancholischen Ambient-Track mit Klavier', expected: [c('song', 'generate(melancholischen Ambient-Track mit Klavier)')] },
  { task: 'Sag den Leuten: gleich geht es weiter', expected: [c('voice', 'speak(gleich geht es weiter)')] },
  { task: 'Erkennst du mein MIDI-Keyboard? Such nochmal nach Geräten', expected: [c('midi-controller', 'rescan')] },
  { task: 'Erst Tempo 124, danach Aufnahme starten', expected: [c('transport', 'set_tempo(124)'), c('record', 'start')] },
  { task: 'Stopp die Wiedergabe und beende die Aufnahme', expected: [c('transport', 'stop'), c('record', 'stop')] },
  { task: 'Lös den Drop aus', expected: [c('drop', 'auto_drop')] },
  // Kein Befehl
  { task: 'Wie wird das Wetter morgen?', expected: null },
  { task: 'Was ist ein Kompressor?', expected: null },
  { task: 'Mach es lauter', expected: null },
  { task: 'Etwas schneller', expected: null },
  { task: 'Bitte nicht stoppen', expected: null },
  { task: 'Danke, das war super', expected: null },
  { task: 'Ändere das Tempo', expected: null },
  { task: 'Tempo 900', expected: null },
  { task: 'Bestell mir eine Pizza', expected: null },
  { task: 'Lösch alle meine Projekte', expected: null },
  { task: 'Warum ist der Bass so leise?', expected: null },
  { task: 'Erzähl mir einen Witz', expected: null },
];
