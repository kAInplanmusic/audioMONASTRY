/**
 * Befehlsverständnis der KI-Simulation: freie Sprache (DE/EN) → geprüfte Katalog-Kommandos.
 *
 * Ablauf: Satz in Teilbefehle trennen, je Teil die Bedeutung mit Beispielsätzen vergleichen (semanticLexicon),
 * Werte auslesen, am Ende dieselbe Prüfung wie beim echten Modell (validateExecutorOutput im DawExecutor).
 * Unsicher, verneint, Wert fehlt oder fachfremd → Rückfrage statt geratenem Befehl. Es wird nichts erfunden.
 */
import { NUMERIC_PARAM_RANGES, type ExecutorCommand } from '../dawExecutor';
import { DSP_PARAM_RANGES, MASTER_PARAM_RANGES } from '../../dsp/suiteCommands';
import { cosine, type SemanticLexicon } from './semanticLexicon';

export type Understanding =
  | { ok: true; commands: ExecutorCommand[]; confidence: number }
  | { ok: false; question: string };

type Slot = 'bpm' | 'db' | 'seconds' | 'channel' | 'freq' | 'program' | 'kit' | 'pattern' | 'preset' | 'setup' | 'spatialMode' | 'perforMode';
interface Intent { pluginId: string; command: string; slot?: Slot; examples: string[]; ask?: string }

/** Zahlen sind im Vergleich durch „5“ ersetzt: Die Bedeutung hängt nicht am Wert. */
const INTENTS: readonly Intent[] = [
  { pluginId: 'transport', command: 'set_tempo', slot: 'bpm', ask: 'Auf wie viele BPM? Zum Beispiel: Tempo 128.', examples: ['tempo auf 5 bpm', 'stell die geschwindigkeit auf 5', 'geh auf 5 bpm', 'set the tempo to 5', 'speed up to 5 bpm', 'bring it to 5 bpm', 'ändere das tempo', 'tempo 5'] },
  { pluginId: 'transport', command: 'play', examples: ['wiedergabe starten', 'abspielen', 'spiel ab', 'los geht es', 'leg los', 'fang an zu spielen', 'lass die musik laufen', 'press play', 'start playback', 'start the music', 'weiter abspielen'] },
  { pluginId: 'transport', command: 'stop', examples: ['wiedergabe stoppen', 'musik anhalten', 'stopp', 'hör auf zu spielen', 'pause', 'musik aus', 'stop the music', 'stop playing', 'halte die wiedergabe an'] },
  { pluginId: 'mixer', command: 'gain', slot: 'db', ask: 'Auf wie viel dB? Zum Beispiel: Mixer auf −6 dB.', examples: ['mixer pegel auf 5 db', 'lautstärke auf 5 db', 'master fader auf 5 dezibel', 'set the master volume to 5 db', 'mixer gain 5 db', 'mach es lauter', 'leiser machen', 'turn it up', 'turn the volume down'] },
  { pluginId: 'mixer', command: 'fade_in_main', slot: 'seconds', ask: 'Über wie viele Sekunden einblenden?', examples: ['main in 5 sekunden einblenden', 'main über 5 sekunden einfaden', 'langsam einblenden 5 sekunden', 'fade in the main over 5 seconds'] },
  { pluginId: 'mixer', command: 'channel', slot: 'channel', ask: 'Welcher Kanal?', examples: ['kanal 5 auswählen', 'wechsle zu kanal 5', 'mixer kanal 5', 'select channel 5', 'go to channel 5'] },
  { pluginId: 'drop', command: 'pattern', slot: 'pattern', ask: 'Welches Drop-Pattern?', examples: ['drop pattern laden', 'wähle das drop muster', 'load the drop pattern'] },
  { pluginId: 'drop', command: 'auto_drop', examples: ['auto drop auslösen', 'drop starten', 'jetzt den drop bringen', 'trigger the drop', 'let the drop hit'] },
  { pluginId: 'drop', command: 'status', examples: ['drop status', 'wie steht es um den drop', 'status of the drop zone'] },
  { pluginId: 'song', command: 'status', examples: ['wie weit ist der song', 'status der song generierung', 'ist der song schon fertig', 'song generation progress'] },
  { pluginId: 'effect', command: 'automate', examples: ['effekte automatisieren', 'filter sweep im effekt', 'fx automation starten', 'automate the effects', 'effekt fahrt starten'] },
  { pluginId: 'effect', command: 'status', examples: ['effekt status', 'fx status', 'welche effekte sind aktiv'] },
  { pluginId: 'syntisampler', command: 'note', slot: 'freq', ask: 'Welche Frequenz in Hz?', examples: ['spiel einen ton mit 5 hz', 'note mit 5 hertz', 'play a tone at 5 hz', 'synth note 5 hz'] },
  { pluginId: 'syntisampler', command: 'trigger', examples: ['sample auslösen', 'sample abfeuern', 'synth antriggern', 'fire the sample', 'trigger the synth'] },
  { pluginId: 'syntisampler', command: 'pattern_four', examples: ['four on the floor', 'four-on-the-floor pattern', 'gerader viertel beat', 'kick auf jedem schlag', 'straight techno kick pattern', 'viertel pattern'] },
  { pluginId: 'syntisampler', command: 'pattern_break', examples: ['breakbeat', 'breakbeat pattern', 'gebrochener beat', 'broken beat pattern'] },
  { pluginId: 'syntisampler', command: 'pattern_random', examples: ['zufälliges synth pattern', 'random synth pattern', 'würfel ein synth muster', 'synth pattern zufall'] },
  { pluginId: 'drumsampler', command: 'kit', slot: 'kit', ask: 'Welches Drumkit? Zum Beispiel: 808 Kit.', examples: ['drumkit laden', 'lade das 5 kit', '5er drum kit', 'load the 5 drum kit', 'schlagzeug kit wechseln'] },
  { pluginId: 'drumsampler', command: 'pattern_random', examples: ['zufälliges drum pattern', 'würfel einen schlagzeug beat', 'random drum beat', 'überraschender drum rhythmus'] },
  { pluginId: 'drumsampler', command: 'trigger', examples: ['drum pad auslösen', 'drumpad antriggern', 'hit the drum pad', 'trommel anspielen'] },
  { pluginId: 'instru', command: 'program', slot: 'program', ask: 'Welche Programmnummer (0–127)?', examples: ['instrument programm 5', 'midi programm 5 wählen', 'switch instrument to program 5', 'instrument wechseln'] },
  { pluginId: 'biblio', command: 'sync', examples: ['bibliothek synchronisieren', 'bibliothek abgleichen', 'sync the library', 'sammlung aktualisieren'] },
  { pluginId: 'biblio', command: 'load', examples: ['ausgewähltes sample laden', 'lade die auswahl', 'load the selection', 'markierte datei laden'] },
  { pluginId: 'sound', command: 'trigger', examples: ['sound auslösen', 'sound abspielen', 'geräusch abfeuern', 'trigger the sound', 'fire the sound effect'] },
  { pluginId: 'sound', command: 'status', examples: ['sound status', 'zustand der sound engine', 'sound engine state'] },
  { pluginId: 'stem', command: 'separate', examples: ['stems trennen', 'track in einzelne spuren zerlegen', 'gesang vom rest trennen', 'vocals extrahieren', 'split the song into stems', 'separate the vocals', 'acapella erzeugen'] },
  { pluginId: 'stem', command: 'status', examples: ['stem status', 'stand der stem trennung', 'stem warteschlange', 'stem queue'] },
  { pluginId: 'spatial', command: 'setup', slot: 'setup', ask: 'Welches Setup? Zum Beispiel: 7.1.', examples: ['lautsprecher setup laden', 'spatial setup 5 laden', 'surround setup 5', 'raumklang anlage 5 einstellen', 'load speaker layout 5'] },
  { pluginId: 'spatial', command: 'mode', slot: 'spatialMode', ask: 'Welcher Raum-Modus: ON_TOP oder SEPARATION?', examples: ['raum modus umstellen', 'spatial modus', 'spatial mode', 'set the room mode'] },
  { pluginId: 'eq', command: 'automate', examples: ['equalizer automatisieren', 'eq sweep', 'eq fahrt', 'automate the eq', 'equalizer sweep starten'] },
  { pluginId: 'dsp', command: 'automate', examples: ['dsp automatisieren', 'cutoff automatisieren', 'automate dsp parameters', 'dsp fahrt starten'] },
  { pluginId: 'master', command: 'preset', slot: 'preset', ask: 'Welches Mastering-Preset?', examples: ['mastering preset laden', 'master voreinstellung wählen', 'load a mastering preset'] },
  { pluginId: 'master', command: 'status', examples: ['master status', 'zustand der mastering kette', 'mastering chain state'] },
  { pluginId: 'record', command: 'start', examples: ['aufnahme starten', 'nimm auf', 'mitschneiden', 'start recording', 'record this', 'aufzeichnung beginnen'] },
  { pluginId: 'record', command: 'stop', examples: ['aufnahme stoppen', 'aufnahme beenden', 'beende die laufende aufnahme', 'stop recording', 'mitschnitt beenden', 'end the recording'] },
  { pluginId: 'record', command: 'status', examples: ['aufnahme status', 'läuft die aufnahme', 'recorder status', 'are we recording'] },
  { pluginId: 'ai', command: 'plan', examples: ['mach einen plan', 'plane die nächsten schritte', 'plan the next step', 'was sollen wir als nächstes tun'] },
  { pluginId: 'ai', command: 'status', examples: ['ki status', 'ist die ki bereit', 'ai status'] },
  { pluginId: 'perfor', command: 'mode', slot: 'perforMode', ask: 'Welcher Monitor-Modus?', examples: ['performance monitor modus', 'leistungsanzeige umstellen', 'performance mode'] },
  { pluginId: 'perfor', command: 'reset', examples: ['performance werte zurücksetzen', 'leistungsstatistik zurücksetzen', 'reset performance statistics'] },
  { pluginId: 'perfor', command: 'status', examples: ['performance status', 'wie ist die auslastung', 'latenz anzeigen', 'show cpu load'] },
  { pluginId: 'midi-controller', command: 'rescan', examples: ['midi geräte suchen', 'midi geräte neu scannen', 'controller erkennen', 'scan for midi devices'] },
  { pluginId: 'midi-controller', command: 'learn', examples: ['midi learn', 'midi regler anlernen', 'learn a midi control'] },
  { pluginId: 'midi-controller', command: 'mapping', examples: ['midi mapping anzeigen', 'controller belegung', 'show the midi mapping'] },
];

/** Fachfremdes und Fragen: gewinnt eines davon, gibt es keinen Befehl. */
const OTHER = ['wie wird das wetter', 'was ist ein kompressor', 'was bedeutet das', 'erzähl mir etwas', 'danke schön', 'das war super', 'hallo', 'wie geht es dir',
  'bestell etwas zu essen', 'lösche die projekte', 'delete everything', 'schreib eine e-mail', 'what is the meaning of this', 'tell me a story', 'wie spät ist es',
  'wer bist du', 'das gefällt mir', 'ich weiß nicht', 'öffne den browser', 'kaufe tickets'];

/** Worte, die ein Plugin eindeutig nennen; gleichen die Unschärfe des Satzvergleichs aus. */
const CUES: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/\b(drum\w*|schlagzeug\w*|trommel\w*)/, ['drumsampler']], [/\b(synth\w*|synti\w*)/, ['syntisampler']],
  [/\b(sample|samples)\b/, ['syntisampler', 'biblio']], [/\b(stems?|stem-\w+)\b/, ['stem']], [/\b(spatial\w*|raum\w*|surround)\b/, ['spatial']],
  [/\b(eq|equalizer|entzerrer|eqmonk)\b/, ['eq']], [/\bdsp\b/, ['dsp']], [/\b(fx|effekt\w*|effects?)\b/, ['effect']],
  [/\bmaster(ing)?\b/, ['master', 'mixer']], [/\b(midi)\b/, ['midi-controller', 'instru']], [/\b(controller)\b/, ['midi-controller']],
  [/\b(performance\w*|leistung\w*|auslastung)/, ['perfor']], [/\b(aufnahme\w*|aufzeichn\w*|record\w*|mitschn\w*|nimm\b.*\bauf)/, ['record']],
  [/\bdrop\b|\bdrops?-/, ['drop']], [/\b(bibliothek\w*|library)\b/, ['biblio']], [/\b(kanal|channel|mixer\w*|fader|main|lautstärke|volume|pegel)\b/, ['mixer']],
  [/\b(bpm|tempo|geschwindigkeit|wiedergabe|playback|musik|music)\b/, ['transport']], [/\bsounds?\b/, ['sound']], [/\bsong\w*/, ['song']],
  [/\binstrument\w*/, ['instru']], [/\b(ki|ai)\b/, ['ai']],
];
const STATUS = /\b(status|stand|zustand|fortschritt|progress|wie weit|wie steht|warteschlange|queue|läuft die)\b/;
const QUESTION = /^(was|warum|wieso|weshalb|wer|wo|wann|wie|what|why|who|where|when|how|kannst du mir erklären)\b/;
const NEGATION = /\b(nicht|kein|keine|keinen|don'?t|do not|never|niemals)\b/;
/** Start und Stopp liegen im Satzvergleich nah beieinander; hier entscheidet das Wort, nicht die Nähe. */
const ENDING = /\b(stopp?\w*|beend\w*|halt\w*|anhalten|pausier\w*|pause|aus|aufhören|hör auf|ende|schluss|end|quit)\b/;
const BEGINNING = /\b(start\w*|play\w*|abspiel\w*|spiel\w*|los|leg los|beginn\w*|weiter|an|begin)\b/;
const RELATIVE = /\b(lauter|leiser|schneller|langsamer|louder|quieter|faster|slower)\b/;

const ONES: Readonly<Record<string, number>> = { null: 0, ein: 1, eins: 1, eine: 1, einen: 1, zwei: 2, drei: 3, vier: 4, fünf: 5, sechs: 6, sieben: 7, acht: 8, neun: 9, zehn: 10, elf: 11, zwölf: 12,
  dreizehn: 13, vierzehn: 14, fünfzehn: 15, sechzehn: 16, siebzehn: 17, achtzehn: 18, neunzehn: 19 };
const TENS: Readonly<Record<string, number>> = { zwanzig: 20, dreißig: 30, vierzig: 40, fünfzig: 50, sechzig: 60, siebzig: 70, achtzig: 80, neunzig: 90 };

/** „hundertachtundzwanzig“ → 128; sonst null. Artikel wie „ein“ allein zählen nicht als Zahl. */
export function germanNumber(word: string): number | null {
  if (/^(ein|eine|einen)$/.test(word)) return null;
  const below100 = (w: string): number | null => {
    if (w === '') return 0;
    if (w in ONES) return ONES[w];
    if (w in TENS) return TENS[w];
    const m = /^(.+)und(.+)$/.exec(w);
    return m && m[1] in ONES && m[2] in TENS ? ONES[m[1]] + TENS[m[2]] : null;
  };
  const m = /^(.*?)hundert(?:und)?(.*)$/.exec(word);
  if (!m) return word ? below100(word) : null;
  const hundreds = m[1] === '' ? 1 : ONES[m[1]];
  const rest = below100(m[2]);
  return hundreds === undefined || rest === null ? null : hundreds * 100 + rest;
}

/** Zahlwörter → Ziffern, „minus acht“ → „-8“, Komma → Punkt. */
function normalizeNumbers(text: string): string {
  return text.replace(/[\p{L}]+/gu, (word) => { const n = germanNumber(word); return n === null ? word : String(n); })
    .replace(/(\d),(\d)/g, '$1.$2').replace(/[−–](?=\s?\d)/g, '-').replace(/\bminus\s+(?=\d)/g, '-').replace(/\bplus\s+(?=\d)/g, '+');
}

const TEXT_ARG = (value: string): string => value.replace(/[(),]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^["'„“]+|["'“”.!?]+$/g, '').slice(0, 200);

/** Befehle mit freiem Text: Der Inhalt bleibt unangetastet, Zahlen darin sind Daten. */
function freeText(original: string): ExecutorCommand | null {
  const make = (pluginId: string, name: string, raw: string | undefined, lower = false): ExecutorCommand | null => {
    const text = TEXT_ARG(raw ?? '');
    return text ? { pluginId, command: `${name}(${lower ? text.toLowerCase() : text})` } : null;
  };
  let m = /(?:vocal|gesang|sing)[\p{L}-]*\s*-?(?:song|lied)?[^:]*\b(?:text|lyrics?)\b[^:]*:\s*(.+)$/iu.exec(original);
  if (m && /song|lied/i.test(original)) return make('voice', 'song', m[1]);
  m = /^(?:bitte\s+)?(?:sing|singe)\b[^:]*:\s*(.+)$/iu.exec(original);
  if (m) return make('voice', 'sing', m[1]);
  m = /^(?:bitte\s+)?(?:sag|sage|sprich|say|speak|ansage)\b[^:]*:\s*(.+)$/iu.exec(original);
  if (m) return make('voice', 'speak', m[1]);
  m = /^(?:bitte\s+)?(?:generier\w*|erstell\w*|erzeug\w*|schreib\w*|komponier\w*|mach|generate|create|compose|write|make)\s+(?:mir\s+|me\s+)?(?:(?:einen?|ein|a|an)\s+)?(.*)$/iu.exec(original);
  if (m && /(song|track|lied|stück|tune)/i.test(m[1])) {
    const named = /^[\p{L}-]*(?:song|track|lied|stück|tune)\s*:\s*(.+)$/iu.exec(m[1]);
    return make('song', 'generate', named ? named[1] : m[1]);
  }
  m = /(?:such\w*|find\w*|search|look)\b.*?\b(?:bibliothek|library|sammlung)\b\s*(?:nach|for)\s+(.+)$/iu.exec(original);
  if (m) return make('biblio', 'search', m[1], true);
  m = /^(?:durchsuche|such\w*|find\w*|search(?:\s+for)?|look for)\s+(?:mir\s+|me\s+)?(?:nach\s+)?(?:(?:einen?|eine|a|an)\s+)?(.+?)(?:\s+(?:in der|im|in the|from the)\s+(?:bibliothek|library|sammlung).*)?$/iu.exec(original);
  if (m && !/\b(midi|geräte|devices?|controller)\b/i.test(original)) return make('biblio', 'search', m[1], true);
  m = /^(?:hast du|gibt es|haben wir|do we have|got any)\s+(?:irgendwo\s+)?(?:(?:einen?|eine|a|an|any)\s+)?(.+?)\s*\??$/iu.exec(original);
  if (m) return make('biblio', 'search', m[1], true);
  return null;
}

const REGIONS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(sub)?(bass|bässe|basse|tiefen|low ?end|lows)\b/, '1-3'], [/\b(mitten|mids?|midrange)\b/, '5-8'], [/\b(höhen|highs?|treble|hochton)\b/, '9-10'],
];
const UP = /\b(mehr|anheben|heb\w*|erhöh\w*|fetter|kräftiger|druckvoller|rauf|höher|boost|more|raise|zu wenig|fehl\w*|zu dünn|add)\b/;
const DOWN = /\b(weniger|absenken|senk\w*|reduzier\w*|runter|tiefer|raus|cut|less|reduce|lower|zu viel|zu laut|out of|dröhn\w*|too much)\b/;
const CHARACTER: ReadonlyArray<readonly [RegExp, string, number]> = [
  [/\b(dumpf|muffig|dull|muffled)\b/, '9-10', 2], [/\b(schrill|scharf|harsch|zischt|harsh|shrill|spitz)\b/, '9-10', -2],
  [/\b(mumpfig|matschig|muddy|boomy)\b/, '4-5', -2], [/\b(dünn|thin)\b/, '1-3', 2],
];

/** Klangwünsche → eqMONK (10 Bänder, `shared/eqBands.ts`). Ohne Zahl ±2 dB, „etwas“ ±1, „deutlich/viel“ ±4. */
function tone(text: string): ExecutorCommand | null {
  let bands: string | undefined, sign = 0;
  for (const [pattern, range] of REGIONS) if (pattern.test(text)) { if (bands) return null; bands = range; }
  if (bands) { const up = UP.test(text), down = DOWN.test(text); if (up === down) return null; sign = up ? 1 : -1; }
  else for (const [pattern, range, delta] of CHARACTER) if (pattern.test(text)) { bands = range; sign = Math.sign(delta); break; }
  if (!bands) return null;
  const value = /(\d+(?:\.\d+)?)\s*(?:db|dezibel|decibels?)\b/.exec(text);
  const size = value ? Number(value[1]) : /\b(etwas|bisschen|leicht|slightly|a bit)\b/.test(text) ? 1 : /\b(deutlich|viel mehr|viel weniger|stark|a lot)\b/.test(text) ? 4 : 2;
  if (!(size > 0 && size <= NUMERIC_PARAM_RANGES.deltaDb.max)) return null;
  return { pluginId: 'eq', command: `shift_gain(${bands}, ${sign * size})` };
}

/** Bandbereiche des 15-Band-EQ von masterMONK, gleiche Klangbereiche wie bei eqMONK. */
const MASTER_BANDS: Readonly<Record<string, string>> = { '1-3': '1-5', '4-5': '6-8', '5-8': '7-12', '9-10': '13-15' };
const STAGES: ReadonlyArray<readonly [RegExp, string, string]> = [
  [/\b(multiband\S*|mehrband\S*)/, 'mb', 'Multiband-Kompressor'], [/\b(sättigung\w*|saturation|saturator|exciter|röhre\w*|tube)\b/, 'sat', 'Sättigung'],
  [/\b(kompressor\w*|compressor|kompression|compression|buskompressor)\b/, 'comp', 'Kompressor'],
  [/\b(stereobreite|stereobild|stereo\s?(?:breite|bild|width|image)|stereo|mono)\b/, 'stereo', 'Stereobild'], [/\blimiter\w*\b/, 'limiter', 'Limiter'],
];
/** Regler je Stufe: Wort im Satz → Name im Katalog. Ohne Treffer wird nicht geraten. */
const STAGE_PARAMS: ReadonlyArray<readonly [string, RegExp, string]> = [
  ['sat', /\b(drive|antrieb|sättigung|saturation|röhre)\b/, 'sat.drive'], ['sat', /\bexciter\b/, 'sat.exciter'],
  ...['comp', 'mb'].flatMap((stage) => [[stage, /\b(threshold|schwelle|schwellwert)\b/, `${stage}.threshold`], [stage, /\b(ratio|verhältnis)\b/, `${stage}.ratio`]] as const),
  ['comp', /\battack\b/, 'comp.attack'], ['comp', /\brelease\b/, 'comp.release'], ['comp', /\b(makeup|make-up|aufholverstärkung)\b/, 'comp.makeup'], ['comp', /\bknee\b/, 'comp.knee'],
  ['stereo', /\b(breite|stereobreite|width)\b/, 'stereo.width'], ['stereo', /\bmono\b/, 'stereo.monoHz'],
  ['limiter', /\b(ceiling|decke|obergrenze)\b/, 'limiter.ceiling'], ['limiter', /\brelease\b/, 'limiter.release'], ['limiter', /\b(gain|input|eingang)\b/, 'limiter.gain'],
];
/** Regler von 0 bis 1 (bzw. 0 bis 2) werden in Prozent gesprochen. */
const PERCENT = new Set(['sat.exciter', 'stereo.width']);
const OFF_WORD = /\b(aus|ab|ausschalten|abschalten|deaktivier\w*|off|disable|bypass)\b/, ON_WORD = /\b(an|ein|einschalten|anschalten|aktivier\w*|zuschalten|on|enable)\b/;

/** Mastering-Kette von masterMONK bzw. dspMONK (nur wenn der Satz „dsp“ nennt). null = kein solcher Wunsch. */
function mastering(text: string): Understanding | null {
  const pluginId = /\bdsp(monk)?\b/.test(text) ? 'dsp' : 'master', name = pluginId === 'dsp' ? 'dspMONK' : 'masterMONK';
  const done = (command: string): Understanding => ({ ok: true, commands: [{ pluginId, command }], confidence: 0.9 });
  const off = OFF_WORD.test(text), on = ON_WORD.test(text);
  const eq = pluginId === 'master' && /\b(mastermonk|master(ing)?[- ]?(eq|equalizer))\b/.test(text);
  if (eq) {
    const shift = tone(text);
    if (shift) return done(shift.command.replace(/^shift_gain\(([^,]+)/, (_all, bands: string) => `eq_shift(${MASTER_BANDS[bands]}`));
    if (/\b(eq|equalizer)\b/.test(text) && on !== off) return done(`stage_${on ? 'on' : 'off'}(eq)`);
  }
  const named = STAGES.find(([pattern]) => pattern.test(text));
  if (!named) return null;
  const [, stage, label] = named, value = /[+-]?\d+(?:\.\d+)?/.exec(text.replace(/\b(\d+(?:\.\d+)?)\s*(?::|zu)\s*1\b/, '$1'));
  if (pluginId === 'master' && stage === 'limiter') return { ok: false, question: 'Der Limiter von masterMONK bleibt aus Sicherheit Handarbeit. Meinst du den von dspMONK? Dann sag es dazu: dsp Limiter an.' };
  if (!value) return on !== off ? done(`stage_${on ? 'on' : 'off'}(${stage})`) : { ok: false, question: `Was soll ich mit „${label}“ in ${name} tun? Zum Beispiel: ${label} an.` };
  const param = STAGE_PARAMS.find(([of, pattern]) => of === stage && pattern.test(text))?.[2];
  const range = param ? (pluginId === 'master' ? MASTER_PARAM_RANGES : DSP_PARAM_RANGES)[param] : undefined;
  if (!param || !range) return { ok: false, question: `Welcher Regler von „${label}“? Zum Beispiel: ${stage === 'stereo' ? 'Stereobreite 120 %' : stage === 'sat' ? 'Sättigung Drive 4 dB' : `${label} Threshold −18 dB`}.` };
  const scale = PERCENT.has(param) ? 100 : 1, number = Number(value[0]) / scale;
  if (scale === 100 && !/%|prozent|percent/.test(text)) return { ok: false, question: `Wie viel Prozent? Möglich: ${range[0] * 100} bis ${range[1] * 100} %.` };
  if (!(number >= range[0] && number <= range[1])) return { ok: false, question: `Das geht nur von ${range[0] * scale} bis ${range[1] * scale}.` };
  return done(`stage_set(${param}, ${number})`);
}

const STOPWORDS = new Set('das den die der ein eine einen drop pattern muster preset kit drumkit drum mastering master laden lade lad wähle auf in im modus mode performance monitor bitte the a load to set stell stelle setze nimm gib mir für mit und zu please select choose use switch'.split(' '));
function namedValue(text: string, after: RegExp): string | null {
  const words = text.replace(/[^\p{L}\p{N}_.\- ]/gu, ' ').split(/\s+/).filter(Boolean);
  const anchor = words.findIndex((w) => after.test(w));
  const usable = (w: string | undefined): w is string => !!w && !STOPWORDS.has(w) && !after.test(w);
  if (anchor >= 0 && usable(words[anchor + 1])) return words[anchor + 1];
  return words.filter(usable).at(-1) ?? null;
}

function slotValue(slot: Slot, text: string): string | null {
  const numbers = [...text.matchAll(/[+-]?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
  const inRange = (param: string, value: number | undefined): string | null => {
    const range = NUMERIC_PARAM_RANGES[param];
    return value !== undefined && value >= range.min && value <= range.max && (!range.integer || Number.isInteger(value)) ? String(value) : null;
  };
  switch (slot) {
    case 'bpm': case 'channel': case 'program': case 'freq': return numbers.length === 1 ? inRange(slot, numbers[0]) : null;
    case 'seconds': { const m = /(\d+(?:\.\d+)?)\s*(?:s|sek\w*|sec\w*)\b/.exec(text); return inRange('seconds', m ? Number(m[1]) : numbers.length === 1 ? numbers[0] : undefined); }
    case 'db': { const m = /([+-]?\s?\d+(?:\.\d+)?)\s*(?:db|dezibel|decibels?)\b/.exec(text); return inRange('db', m ? Number(m[1].replace(/\s/g, '')) : undefined); }
    case 'kit': return /\b(\d{3})(?:er|\b)/.exec(text)?.[1] ?? namedValue(text, /^(drum)?-?kit$/);
    case 'pattern': return namedValue(text, /(pattern|muster)$/);
    case 'preset': return namedValue(text, /preset$/);
    case 'setup': return /\b(\d{1,2}\.\d)\b/.exec(text)?.[1] ?? null;
    case 'spatialMode': return /on[_ -]?top/.test(text) ? 'ON_TOP' : /separation|trennung/.test(text) ? 'SEPARATION' : null;
    case 'perforMode': return namedValue(text, /^(modus|mode)$/);
  }
}

const ACCEPT = 0.52;
const MARGIN = 0.03;

export class CommandUnderstanding {
  private readonly vectors: Array<{ intent: Intent | null; vector: Float32Array }>;

  constructor(private readonly lexicon: SemanticLexicon) {
    this.vectors = [
      ...INTENTS.flatMap((intent) => intent.examples.map((example) => ({ intent, vector: lexicon.embed(example) }))),
      ...OTHER.map((example) => ({ intent: null, vector: lexicon.embed(example) })),
    ];
  }

  understand(task: string): Understanding {
    const original = task.normalize('NFKC').replace(/\s+/g, ' ').trim();
    const spoken = freeText(original);
    if (spoken) return { ok: true, commands: [spoken], confidence: 1 };
    const text = normalizeNumbers(original.toLowerCase()).replace(/[.!]+$/, '');
    const parts = text.split(/\s*(?:[;.?!](?:\s+|$)|,?\s+(?:und dann|and then|danach|anschließend|dann|then|und|and)\s+|,\s+(?:danach|dann)\s+)/).filter(Boolean);
    if (parts.length > 1) {
      const results = parts.map((part) => this.single(part));
      const good = results.filter((r): r is Extract<Understanding, { ok: true }> => r.ok);
      if (good.length === results.length) return { ok: true, commands: good.flatMap((r) => r.commands), confidence: Math.min(...good.map((r) => r.confidence)) };
      // „Erkennst du mein Keyboard? Such neu.“: eine Vorrede ohne Wunsch darf wegfallen, ein halb verstandener Auftrag nicht.
      if (/\?\s/.test(text) && good.length === 1 && results.at(-1)?.ok) return good[0];
    }
    return this.single(text);
  }

  private single(raw: string): Understanding {
    const text = raw.replace(/^(erst|zuerst|first)\s+/, '').trim();
    const unsure: Understanding = { ok: false, question: 'Das habe ich nicht sicher als Studio-Befehl verstanden. Bitte kurz und konkret, zum Beispiel: Tempo 128, Bass 2 dB anheben, Aufnahme starten.' };
    if (NEGATION.test(text)) return { ok: false, question: 'Verneinte Anweisungen führe ich nicht aus. Sag bitte, was passieren soll.' };
    if (QUESTION.test(text) && !STATUS.test(text)) return unsure;
    const suite = mastering(text);
    if (suite) return suite;
    const eq = tone(text);
    if (eq) return { ok: true, commands: [eq], confidence: 0.9 };

    const vector = this.lexicon.embed(text.replace(/[+-]?\d+(?:\.\d+)?/g, '5'));
    const cued = new Set(CUES.filter(([pattern]) => pattern.test(text)).flatMap(([, plugins]) => plugins));
    const best = new Map<Intent | null, number>();
    for (const { intent, vector: example } of this.vectors) {
      let score = cosine(vector, example);
      if (intent) {
        if (cued.size > 0) score += cued.has(intent.pluginId) ? 0.15 : -0.1;
        if (intent.pluginId === 'transport' || intent.pluginId === 'record') {
          if (ENDING.test(text) && (intent.command === 'play' || intent.command === 'start')) score -= 0.4;
          else if (BEGINNING.test(text) && !ENDING.test(text) && intent.command === 'stop') score -= 0.4;
        }
        if (STATUS.test(text) !== (intent.command === 'status')) score -= 0.2;
      }
      if (score > (best.get(intent) ?? -1)) best.set(intent, score);
    }
    const ranked = [...best].sort((a, b) => b[1] - a[1]);
    const [intent, score] = ranked[0];
    if (!intent || score < ACCEPT || score - (ranked[1]?.[1] ?? 0) < MARGIN) return unsure;
    if (!intent.slot) return { ok: true, commands: [{ pluginId: intent.pluginId, command: intent.command }], confidence: Math.min(1, score) };
    const value = slotValue(intent.slot, text);
    if (value === null) return { ok: false, question: RELATIVE.test(text) ? `Relativ kann ich das in der Simulation nicht. ${intent.ask}` : intent.ask! };
    return { ok: true, commands: [{ pluginId: intent.pluginId, command: `${intent.command}(${value})` }], confidence: Math.min(1, score) };
  }
}
