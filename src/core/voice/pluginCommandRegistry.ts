/**
 * audioMONASTRY · Plugin-Kommando-Registry (Voice-/KI-/MOA-Steuerung)
 * ===================================================================
 * Verdrahtet die FINALEN 16 Plugins + System-Module mit dem VoiceControlService:
 *   - transport (global), mixer, spatial, effect, dsp, eq, voice, stem,
 *     sound, song, drop, ai, midi-controller (Settings-Layer)
 *   - syntisampler, drumsampler, instru, biblio, master, record, perfor
 *   - zusätzlich gibt es für JEDE Plugin-ID die generischen Kommandos
 *     activate/deactivate/route (über pluginAudioRouter, P3-2).
 * mastergraphMONK, aiMONK und perforMONK sind System-Module (KEINE Plugins).
 *
 * Die Audio-Engine/Backends werden bewusst lazy importiert, damit die
 * Core-Module ohne Tone/Web-Audio laden (Interface-Boundary-Regel).
 */
import { voiceControlService } from './VoiceControlService';
import type { TrackType } from '../../types';
import { controlBus } from '../events/ControlBus';
import { isEqBandSet, toEqBandQs, toEqBandValues } from '../../../shared/eqBands';
import type { DeskChannelControl } from '../input/shortcuts';
import { SOURCE_CHANNEL } from '../../plugins/sourceChannels';

/** Verbindliche Plugin-IDs (ARCH-PLUGIN-001: 16 MONKs + System-Module). */
export const PLUGIN_COMMAND_IDS: readonly string[] = Object.freeze([
  'mixer', 'drop', 'song', 'effect', 'syntisampler', 'drumsampler', 'instru', 'biblio',
  'voice', 'sound', 'stem', 'spatial', 'eq', 'dsp', 'master', 'record',
  'ai', 'perfor',
]);

let registered = false;

function registerDefaultVoiceCommands(): void {
  if (registered) return;
  registered = true;

  // --- transportMONK (global) -------------------------------------------------
  voiceControlService.registerCommand('transport', 'set_tempo', async (ctx) => {
    const bpm = Number(ctx.intent.parameters.bpm);
    if (!Number.isFinite(bpm)) return;
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.setBpm(bpm);
  });
  voiceControlService.registerCommand('transport', 'play', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    await audioEngine.play();
  });
  voiceControlService.registerCommand('transport', 'stop', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.stop();
  });

  // transport auch als Plugin-Kommando (MOA plant pluginId='transport').
  voiceControlService.registerPluginCommand('transport', 'set_tempo', async (ctx) => {
    const bpm = Number(ctx.intent.parameters.bpm);
    if (!Number.isFinite(bpm)) return;
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.setBpm(bpm);
  }, ['tempo', 'bpm']);
  voiceControlService.registerPluginCommand('transport', 'play', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    await audioEngine.play();
  }, ['play', 'start']);
  voiceControlService.registerPluginCommand('transport', 'stop', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.stop();
  }, ['stop', 'halt']);

  // --- MCP-Funktionen sind in syntisamplerMONK integriert (ARCH-PLUGIN-001) -----
  const dispatchMcpPattern = (preset: 'four' | 'break' | 'random') => {
    controlBus.emit('monk:mcp-pattern', { preset });
  };

  // --- mixerMONK --------------------------------------------------------------
  voiceControlService.registerPluginCommand('mixer', 'gain', async (ctx) => {
    // TODO 3.5: mixerMONK-Pegel = Pult-Master-Fader im Session-Stand (nur Mixer-Halter).
    const { requestDeskMasterLevelDb } = await import('../session/masterLevelSession');
    const db = Number(ctx.intent.parameters.db ?? ctx.intent.parameters.gain);
    if (!Number.isFinite(db)) throw new Error('Pegel braucht einen Wert in dB, zum Beispiel gain(-6).');
    requestDeskMasterLevelDb(Math.max(-48, Math.min(12, db)));
  }, ['gain', 'lautstärke', 'pegel', 'volume']);

  // --- spatialMONK ------------------------------------------------------------
  voiceControlService.registerPluginCommand('spatial', 'setup', async (ctx) => {
    const { audioEngine } = await import('../../utils/audioEngine');
    const { SPATIAL_SETUPS } = await import('../../utils/spatialMath');
    const id = String(ctx.intent.parameters.id ?? ctx.intent.parameters.setup ?? '');
    // Unbekanntes würde der Spatial-Bus still durch 10.0 ersetzen.
    if (!SPATIAL_SETUPS.some((setup) => setup.id === id)) throw new Error(`Unbekanntes Raumformat. Möglich: ${SPATIAL_SETUPS.map((setup) => setup.id).join(', ')}.`);
    audioEngine.setSpatialSetup(id);
  }, ['setup', 'spatial', 'layout']);
  voiceControlService.registerPluginCommand('spatial', 'mode', async (ctx) => {
    const { audioEngine } = await import('../../utils/audioEngine');
    const mode = String(ctx.intent.parameters.mode ?? '').toUpperCase();
    if (mode !== 'ON_TOP' && mode !== 'SEPARATION') throw new Error('Raum-Modus: ON_TOP oder SEPARATION.');
    audioEngine.setSpatialMode(mode);
  }, ['mode', 'modus']);

  // --- instruMONK (ARCH-PLUGIN-001) -------------------------------------------
  voiceControlService.registerPluginCommand('instru', 'program', async (ctx) => {
    const program = Number(ctx.intent.parameters.program ?? 0);
    const { instrumentBackend } = await import('../instrument/InstrumentBackend');
    await instrumentBackend.handleProgramChange(program);
  }, ['program', 'instrument', 'preset']);

  // --- effectMONK / dspMONK / eqMONK -------------------------------------------
  // Nur der Session-Stand: Backend-Main, Monitor und Terminal lesen ihn. Die alten Einzel-Worklets von
  // effect/dsp/eq liegen in keinem Signalweg mehr; eine Rampe dorthin wäre ein stiller Leer-Erfolg.
  const raiseEffectDepth = async () => {
    const [settings, { emitPluginSettings }] = await Promise.all([
      import('../../utils/pluginSettings'),
      import('../../utils/pluginSettingsEvents'),
    ]);
    if (!settings.isPluginSettingsHolder('effect')) throw new Error('Plugin zuerst selbst übernehmen.');
    const saved = settings.readPluginSettings<Record<string, unknown>>('effect', { section: 'backendMain' });
    settings.writePluginSettings('effect', { ...saved, depth: 0.8 }, { section: 'backendMain' });
    const next = settings.readPluginSettings('effect');
    if (next) emitPluginSettings('effect', next, { local: true });
  };
  voiceControlService.registerCommand('effect', 'automate', raiseEffectDepth);
  voiceControlService.registerPluginCommand('effect', 'automate', raiseEffectDepth, ['automat', 'filter', 'sweep']);
  // dsp/eq haben eigene, begrenzte Befehle; ein fester Sprung würde sich im KI-Modus alle 90 s aufaddieren.
  const noSweep = (hint: string) => () => { throw new Error(`Automatische Fahrt gibt es hier nicht. Stattdessen: ${hint}.`); };
  voiceControlService.registerPluginCommand('dsp', 'automate', noSweep('stage_on, stage_set oder filter_set'), ['automat', 'filter', 'sweep']);
  voiceControlService.registerPluginCommand('eq', 'automate', noSweep('shift_gain(1-3, 2)'), ['automat', 'filter', 'sweep']);

  const shiftEq = async (bands: string, deltaDb: number) => {
    const [{ audioEngine }, settings, eq] = await Promise.all([
      import('../../utils/audioEngine'),
      import('../../utils/pluginSettings'),
      import('../audio/eqGainShift'),
    ]);
    if (!settings.isPluginSettingsHolder('eq')) throw new Error('Plugin zuerst selbst übernehmen.');
    const saved = settings.readPluginSettings<{ gains?: number[]; qs?: number[]; power?: boolean; preampDb?: number }>(
      'eq', { legacyKey: 'eq-state' },
    );
    if (saved?.power === false) throw new Error('EQ zuerst aktivieren.');
    const old = saved?.gains;
    // Alter Stand mit 12 oder 36 Bändern: nach Frequenz übernehmen, nicht nach Bandnummer.
    const gains = eq.shiftEqGains(isEqBandSet(old) ? toEqBandValues(old, 0) : old ?? [], bands, deltaDb);
    const qs = isEqBandSet(saved?.qs) ? toEqBandQs(saved.qs) : saved?.qs ?? [];
    audioEngine.updateToneShiftEQ({ bands: eq.eqPluginBands(gains, qs), preampDb: saved?.preampDb });
    settings.writePluginSettings('eq', { ...saved, gains });
    controlBus.emit(eq.EQ_GAINS_CHANGED_EVENT, gains);
  };
  voiceControlService.registerPluginCommand('eq', 'shift_gain', ({ intent }) => shiftEq(String(intent.parameters.bands), Number(intent.parameters.deltaDb)));

  // --- syntisamplerMONK: Synth-Note (ehem. synthesizerMONK) -------------------
  const playSynthNote = async (ctx: { intent: { parameters: Record<string, number | string> } }) => {
    const freq = Number(ctx.intent.parameters.freq ?? 440);
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.noteOnWorklet(Math.max(20, Math.min(20000, freq)), 0.8, 'saw');
  };
  voiceControlService.registerPluginCommand('syntisampler', 'note', playSynthNote, ['note', 'ton', 'freq']);

  // --- voiceMONK --------------------------------------------------------------
  voiceControlService.registerPluginCommand('voice', 'speak', async (ctx) => {
    const { voiceMonkService } = await import('./VoiceMonkService');
    await voiceMonkService.speak(ctx.userId, String(ctx.intent.parameters.text ?? 'Hallo'));
  }, ['sprich', 'speak', 'sage']);
  voiceControlService.registerPluginCommand('voice', 'sing', async (ctx) => {
    const { voiceMonkService } = await import('./VoiceMonkService');
    await voiceMonkService.sing(ctx.userId, { notes: [{ lyric: String(ctx.intent.parameters.text ?? 'Hallo'), midi: 60 }], bpm: 120 });
  }, ['sing', 'singen', 'gesang']);
  voiceControlService.registerPluginCommand('voice', 'song', async (ctx) => {
    const { voiceMonkService } = await import('./VoiceMonkService');
    await voiceMonkService.generateSong(ctx.userId, String(ctx.intent.parameters.text ?? 'Dark warehouse techno'));
  }, ['song', 'lied', 'track']);

  // --- stemMONK ----------------------------------------------------------------
  voiceControlService.registerPluginCommand('stem', 'separate', async () => {
    controlBus.emit('monk:stem-pick-file', undefined);
  }, ['separate', 'stem', 'trennen', 'datei']);

  // --- mixerMONK (Transport: Play/Stop/Tempo; der Player ist ausschließlich der Mixer) ---
  voiceControlService.registerPluginCommand('mixer', 'play', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    await audioEngine.play();
  }, ['play', 'start']);
  voiceControlService.registerPluginCommand('mixer', 'stop', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.stop();
  }, ['stop', 'halt']);
  voiceControlService.registerPluginCommand('mixer', 'tempo', async (ctx) => {
    const bpm = Number(ctx.intent.parameters.bpm);
    if (!Number.isFinite(bpm)) return;
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.setBpm(bpm);
  }, ['tempo', 'bpm']);

  // --- soundMONK ---------------------------------------------------------------
  voiceControlService.registerPluginCommand('sound', 'trigger', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.triggerEvent(SOURCE_CHANNEL.sound, 0.8);
  }, ['trigger', 'sound', 'pad', 'spiele']);

  // --- songMONK ----------------------------------------------------------------
  voiceControlService.registerPluginCommand('song', 'generate', async (ctx) => {
    const text = String(ctx.intent.parameters.prompt ?? ctx.intent.parameters.text ?? ctx.intent.raw ?? '');
    if (text) controlBus.emit('monk:song-generate', { prompt: text });
  }, ['song', 'lied', 'track', 'generiere', 'mache']);

  // --- dropMONK ----------------------------------------------------------------
  voiceControlService.registerPluginCommand('drop', 'pattern', async (ctx) => {
    const preset = String(ctx.intent.parameters.preset ?? 'build');
    controlBus.emit('monk:drop-pattern', { preset });
  }, ['drop', 'pattern', 'build', 'clip']);

  // --- aiMONK ------------------------------------------------------------------
  voiceControlService.registerPluginCommand('ai', 'plan', async (ctx) => {
    const text = String(ctx.intent.parameters.text ?? ctx.intent.raw ?? '');
    if (text) controlBus.emit('monk:ai-plan', { text });
  }, ['plan', 'ki', 'ai', 'mache']);

  // --- mixerMONK: Fade-in auf MAIN (M-2) -----------------------------------------
  // Pult-Module erst beim Befehl laden: statisch zöge das den Audio-Kern in den KI-Baustein (Ladezyklus).
  const parseChannel = async (v: unknown): Promise<TrackType | null> => {
    const s = String(v ?? '').toLowerCase().replace(/^ch(?:annel)?/, '').trim();
    const n = Number.parseInt(s, 10);
    if (Number.isFinite(n) && n >= 1 && n <= 8) return (await import('../../utils/deskTrack')).trackOfDeskChannel(n);
    if (s.includes('kick')) return 'channel1';
    if (s.includes('hat')) return 'channel2';
    if (s.includes('bass')) return 'channel7';
    if (s.includes('lead')) return 'channel8';
    return null;
  };
  voiceControlService.registerPluginCommand('mixer', 'fade_in_main', async (ctx) => {
    const { audioEngine } = await import('../../utils/audioEngine');
    const track = await parseChannel(ctx.intent.parameters.channel ?? ctx.intent.parameters.track) ?? 'channel1';
    const secs = Math.max(1, Number(ctx.intent.parameters.seconds) || 4);
    audioEngine.fadeChannelToMain(track, secs, 0);
  }, ['fade', 'faden', 'einblenden', 'main', 'hochfahren', 'langsam']);

  // --- dropMONK: Auto-Drop aus biblioMONK (M-3) ---------------------------------
  voiceControlService.registerPluginCommand('drop', 'auto_drop', async (ctx) => {
    const { audioEngine } = await import('../../utils/audioEngine');
    const { loadMusicCatalog } = await import('../../data/musicCatalog');
    const catalog = await loadMusicCatalog();
    const wanted = Number.parseInt(String(ctx.intent.parameters.channel ?? ctx.intent.parameters.track ?? '').replace(/\D+/g, ''), 10);
    const q = String(ctx.intent.parameters.query ?? ctx.intent.parameters.artist ?? ctx.intent.parameters.lied ?? '').toLowerCase();
    const cand = catalog.find((t) => !q || `${t.name} ${t.artist}`.toLowerCase().includes(q))
      ?? catalog[0];
    if (!cand) return;
    const { loadTitleOnDesk } = await import('../mixer/deskLoad');
    const res = loadTitleOnDesk({ track: cand, ...(wanted >= 1 && wanted <= 8 ? { channel: wanted - 1 } : {}) });
    if (typeof res === 'string') { console.warn('[auto_drop]', res); return; }
    if (!await res.ready) return;
    const track = res.bus;
    // PREP-6: Drop beat-synced an der nächsten vollen Bar auslösen + langsam einfaden.
    audioEngine.scheduleAtNextBar(() => {
      audioEngine.triggerDesk(track, 0.9);
      audioEngine.fadeChannelToMain(track, 4, 0);
    });
    controlBus.emit('monk:drop-auto', { track: cand.name, url: cand.url, channel: track });
  }, ['auto', 'drop', 'automatisch', 'überleitung', 'biblio', 'passend']);

  // --- ARCH-PLUGIN-001: Handler für die 16-MONK-Ziel-IDs ----------------------
  // syntisamplerMONK = synthesizer + sampler + mcp (Synth/Sampler-Steuerung).
  voiceControlService.registerPluginCommand('syntisampler', 'note', playSynthNote, ['note', 'ton', 'freq']);
  voiceControlService.registerPluginCommand('syntisampler', 'trigger', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.triggerEvent(SOURCE_CHANNEL.syntisampler, 0.8);
  }, ['trigger', 'pad', 'sample', 'spiele']);
  voiceControlService.registerPluginCommand('syntisampler', 'pattern_four', async () => {
    dispatchMcpPattern('four');
  }, ['four', 'floor', 'viertel']);
  voiceControlService.registerPluginCommand('syntisampler', 'pattern_random', async () => {
    dispatchMcpPattern('random');
  }, ['random', 'zufall']);
  voiceControlService.registerPluginCommand('syntisampler', 'pattern_break', async () => {
    dispatchMcpPattern('break');
  }, ['break', 'drum', 'beat']);

  // drumsamplerMONK = drumMONK + Drum-Sampling.
  voiceControlService.registerPluginCommand('drumsampler', 'kit', async (ctx) => {
    const { audioEngine } = await import('../../utils/audioEngine');
    const { DRUM_KITS } = await import('../../data/drumKits');
    const wanted = String(ctx.intent.parameters.kit ?? 'tr-808').toLowerCase().replace(/[^a-z0-9]/g,'');
    const kit=DRUM_KITS.find(item=>item.id.replace(/[^a-z0-9]/g,'')===wanted
      || (/^[0-9]{3}$/.test(wanted) && item.id.endsWith(wanted)));
    if (!kit) throw new Error('Unbekanntes Drumkit');
    audioEngine.setDrumKit(kit.id);
  }, ['kit', 'drum']);
  voiceControlService.registerPluginCommand('drumsampler', 'pattern_random', async () => {
    controlBus.emit('monk:drum-pattern-random', undefined);
  }, ['random', 'zufall', 'pattern']);
  voiceControlService.registerPluginCommand('drumsampler', 'trigger', async () => {
    const { audioEngine } = await import('../../utils/audioEngine');
    audioEngine.triggerEvent(SOURCE_CHANNEL.drumsampler, 0.8);
  }, ['trigger', 'pad', 'sample', 'spiele']);

  // biblioMONK = libraryMONK.
  voiceControlService.registerPluginCommand('biblio', 'sync', async () => {
    const response=await fetch('/api/cloud/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (!response.ok) throw new Error('Cloud-Sync fehlgeschlagen: HTTP '+response.status);
  }, ['sync', 'cloud', 'bibliothek']);
  voiceControlService.registerPluginCommand('biblio', 'search', async (ctx) => {
    controlBus.emit('monk:library-search', String(ctx.intent.parameters.query ?? ''));
  }, ['search', 'suche', 'finden']);
  voiceControlService.registerPluginCommand('biblio', 'load', async () => {
    controlBus.emit('monk:library-load', undefined);
  }, ['load', 'laden', 'auswählen']);

  // masterMONK = masteringMONK.
  voiceControlService.registerPluginCommand('master', 'preset', async (ctx) => {
    const [{ MASTERING_PRESETS }, { presetEq }, settings, { emitPluginSettings }] = await Promise.all([
      import('../../data/masteringPresets'),
      import('../dsp/masterSuiteSettings'),
      import('../../utils/pluginSettings'),
      import('../../utils/pluginSettingsEvents'),
    ]);
    if (!settings.isPluginSettingsHolder('master')) throw new Error('Plugin zuerst selbst übernehmen.');
    const plain = (name: string) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
    const wanted = plain(String(ctx.intent.parameters.preset ?? ''));
    const entries = Object.entries(MASTERING_PRESETS) as [string, { master_me: Record<string, number>; eq: readonly number[] }][];
    const match = entries.find(([k]) => plain(k) === wanted) ?? (wanted.length >= 3 ? entries.find(([k]) => plain(k).includes(wanted)) : undefined);
    if (!match) throw new Error(`Unbekanntes Mastering-Preset. Möglich: ${entries.map(([k]) => k).join(', ')}.`);
    const preset = match[1];
    // Nur der Session-Stand: Rack, Main und Export lesen ihn.
    const saved = settings.readPluginSettings('master');
    const follow = (saved?.masterMe as { loudness_follow?: unknown } | undefined)?.loudness_follow;
    settings.writePluginSettings('master', { ...saved, activePreset: match[0],
        suite: { ...(saved?.suite as object | undefined), eq: presetEq(preset.eq) },
      masterMe: { ...preset.master_me, ...(follow !== undefined ? { loudness_follow: follow as number } : {}) } });
    const next = settings.readPluginSettings('master');
    if (next) emitPluginSettings('master', next, { local: true });
  }, ['preset', 'master', 'mastering']);

  // Mastering-Kette (`suite`) von masterMONK und dspMONK. „Master EQ“ in freier Sprache bleibt eqMONK
  // (localDawCommands). Der Lautsprecher-Ausgang (`output`) ist bewusst nicht erreichbar.
  const editSuite = async (id: 'master' | 'dsp', edit: (cmds: typeof import('../dsp/suiteCommands'), suite: Record<string, unknown>) => Record<string, unknown>) => {
    const [cmds, settings, { emitPluginSettings }] = await Promise.all([
      import('../dsp/suiteCommands'),
      import('../../utils/pluginSettings'),
      import('../../utils/pluginSettingsEvents'),
    ]);
    if (!settings.isPluginSettingsHolder(id)) throw new Error('Plugin zuerst selbst übernehmen.');
    settings.writePluginSettings(id, edit(cmds, settings.readPluginSettings(id, { section: 'suite' }) ?? {}), { section: 'suite' });
    const next = settings.readPluginSettings(id);
    if (next) emitPluginSettings(id, next, { local: true });
  };
  voiceControlService.registerPluginCommand('master', 'eq_shift', ({ intent }) => editSuite('master', (cmds, suite) =>
    cmds.shiftMasterEq(suite, String(intent.parameters.masterBands), Number(intent.parameters.deltaDb))));
  for (const id of ['master', 'dsp'] as const) {
    for (const on of [true, false]) {
      voiceControlService.registerPluginCommand(id, on ? 'stage_on' : 'stage_off', ({ intent }) => editSuite(id, (cmds, suite) =>
        cmds.switchStage(id, suite, String(intent.parameters[`${id}Stage`]), on)));
    }
    voiceControlService.registerPluginCommand(id, 'stage_set', ({ intent }) => editSuite(id, (cmds, suite) =>
      cmds.setStageParam(id, suite, String(intent.parameters[`${id}Param`]), Number(intent.parameters.value))));
  }
  voiceControlService.registerPluginCommand('dsp', 'filter_set', ({ intent: { parameters: p } }) => editSuite('dsp', (cmds, suite) =>
    cmds.setDspFilter(suite, Number(p.slot), String(p.filterType), Number(p.freq), Number(p.bandDb))));

  // recordMONK = recordingMONK.
  voiceControlService.registerPluginCommand('record', 'start', async () => {
    controlBus.emit('monk:recorder-start', undefined);
  }, ['start', 'record', 'aufnahme']);
  voiceControlService.registerPluginCommand('record', 'stop', async () => {
    controlBus.emit('monk:recorder-stop', undefined);
  }, ['stop', 'halt']);

  // perforMONK = performanceMONK (System-Modul).
  voiceControlService.registerPluginCommand('perfor', 'mode', async (ctx) => {
    const mode = String(ctx.intent.parameters.mode ?? 'OSCILLOSCOPE').toUpperCase();
    if (mode !== 'OSCILLOSCOPE' && mode !== 'SPECTROGRAM') throw new Error('Monitor-Modus: OSCILLOSCOPE oder SPECTROGRAM.');
    controlBus.emit('monk:visualizer-mode', mode);
  }, ['mode', 'visual', 'visualizer', 'scope']);
  voiceControlService.registerPluginCommand('perfor', 'reset', async () => {
    const { performanceMonitor } = await import('../../utils/PerformanceMonitor');
    performanceMonitor.stop();
    performanceMonitor.start();
  }, ['reset', 'performance', 'monitor']);

  // MIDI/Controller-Layer (Settings, kein Plugin-Slot).
  voiceControlService.registerPluginCommand('midi-controller', 'rescan', async () => {
    const { audioDeviceManager } = await import('../../utils/audioDeviceManager');
    await audioDeviceManager.refresh();
  }, ['rescan', 'scan', 'controller', 'midi']);
  voiceControlService.registerPluginCommand('midi-controller', 'learn', async () => {
    controlBus.emit('monk:midi-learn', undefined);
  }, ['learn', 'lernen']);
  voiceControlService.registerPluginCommand('midi-controller', 'mapping', async () => {
    controlBus.emit('monk:midi-mapping', undefined);
  }, ['mapping', 'zuordnung']);

  // --- P3-2: generische Router-Kommandos für ALLE Plugin-IDs -------------------
  // Aktivierung/Routing/Parameter laufen über den PluginAudioRouter (OFF/An,
  // Ziel-Kanal, Parameter). Dadurch ist die Registry vollständig mit dem
  // Audio-Router verdrahtet – kein Plugin bleibt ohne Aktivierungs-Kommando.
  for (const id of PLUGIN_COMMAND_IDS) {
    voiceControlService.registerPluginCommand(id, 'activate', async () => {
      const { activatePlugin } = await import('../../core/pluginAudioRouter');
      activatePlugin(id, 'AUTO_AI');
    }, ['an', 'aktivieren', 'on', 'start']);
    voiceControlService.registerPluginCommand(id, 'deactivate', async () => {
      const { deactivatePlugin } = await import('../../core/pluginAudioRouter');
      deactivatePlugin(id);
    }, ['aus', 'deaktivieren', 'off', 'stop']);
    voiceControlService.registerPluginCommand(id, 'route', async () => {
      const { getPluginRoute } = await import('../../core/pluginAudioRouter');
      const route = getPluginRoute(id);
      controlBus.emit('monk:plugin-route', { pluginId: id, route });
    }, ['route', 'ziel', 'kanal']);
  }

  // --- mixerMONK: Kanal-Parameter (P3-2) ----------------------------------------
  // Derselbe Weg wie ein MIDI-Regler: der Pult-Stand ist die Quelle (halter-geprüft in MixerDesk).
  voiceControlService.registerPluginCommand('mixer', 'channel', async (ctx) => {
    const { DESK_CHANNEL_EVENT } = await import('../input/shortcuts');
    const { channel, gain, pan } = ctx.intent.parameters;
    // Katalog und Werkzeuge liefern die Kanalnummer, ältere Aufrufer 'channel3'.
    const n = /^(?:ch(?:annel)?)?([1-8])$/i.exec(String(channel ?? ''));
    if (!n) throw new Error('Kanal 1–8 angeben.');
    if (typeof gain !== 'number' && typeof pan !== 'number') throw new Error('Kanal allein ändert nichts: Pegel oder Panorama fehlen.');
    const send = (patch: DeskChannelControl['patch']) => window.dispatchEvent(new CustomEvent<DeskChannelControl>(DESK_CHANNEL_EVENT, { detail: { index: Number(n[1]) - 1, patch } }));
    if (typeof gain === 'number') send({ fader: Math.max(0, Math.min(1, gain)) });
    if (typeof pan === 'number') send({ pan: Math.max(-1, Math.min(1, pan)) });
  }, ['kanal', 'channel', 'gain', 'pan', 'volume']);

  // --- UI-only Plugins (Status-Meldung, Folgeschritte verdrahten) ---------------
  for (const id of ['song', 'stem', 'sound', 'drop', 'ai', 'master', 'record', 'perfor', 'effect']) {
    voiceControlService.registerPluginCommand(id, 'status', async () => {
      // Zusätzlicher Status-Handler (Kommandos wie "Status").
    }, ['status', 'bereit', 'ready']);
  }
}

/** Audit-Helfer: alle registrierten Plugin-Kommandos (pluginId, action). */
export function listRegisteredPluginCommands(): { pluginId: string; action: string }[] {
  return voiceControlService.listPluginCommands().map((c) => ({ pluginId: c.pluginId, action: c.action }));
}

// Beim Import direkt registrieren (Side-Effect-Modul).
registerDefaultVoiceCommands();
