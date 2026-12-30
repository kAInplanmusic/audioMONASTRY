/**
 * dropMONK – Vorhören und Ausführen am Gerät (App-Schicht über der audioEngine).
 *
 * Vorhören ist privat (Hörprobe). Ausführen darf nur das Pult des DJ (Mixer-Halter), und nur mit
 * einem Eintrag, den der Server freigegeben hat: Teilung und Überlagerung ersetzen ein Stück des
 * geladenen Titels, Pads spielen auf dem eigenen Kanal von dropMONK. Fremde Regler bleiben, wie sie sind.
 */
import type { DropPlan } from '../core/session/djHandoff';
import { DROP_LEAD_S, keyShift, planBars, rootHz, roughGrid, sourceEntry } from '../core/drop/dropPlanner';
import { nextPhrase, refineGrid, renderOverlay, renderPad, renderSplit, runSliced, type Grid, type Pcm, type TitlePatch } from '../core/drop/dropRender';
import { resampleSincToRate } from '../core/audio/sampleResample';
import { SOURCE_CHANNEL } from '../plugins/sourceChannels';
import type { TrackType } from '../types';
import { analyzeMusic, type TrackAnalysis } from './audioAnalyzer';
import { audioEngine } from './audioEngine';

/** Verständliche Meldung, warum ein Drop nicht geht. */
class DropError extends Error {}

const DROP_BUS = SOURCE_CHANNEL.drop;
interface Track { pcm: Pcm; facts: TrackAnalysis; grid: Grid }
const grids = new WeakMap<AudioBuffer, Grid>();

const pcmOf = (b: AudioBuffer): Pcm => ({ left: b.getChannelData(0), right: b.numberOfChannels > 1 ? b.getChannelData(1) : null, sampleRate: b.sampleRate });

async function openTrack(url: string, name: string): Promise<Track> {
  const buffer = await audioEngine.decodedMusic(url).catch(() => null);
  if (!buffer) throw new DropError(`„${name}“ ist nicht ladbar.`);
  const facts = await analyzeMusic(url, buffer), rough = facts && roughGrid(facts);
  if (!facts || !rough) throw new DropError(`„${name}“ hat kein erkennbares Tempo.`);
  const pcm = pcmOf(buffer);
  const grid = grids.get(buffer) ?? refineGrid(pcm, rough);
  grids.set(buffer, grid);
  return { pcm, facts, grid };
}

/** Genaues Taktraster eines Titels; `null` ohne erkennbares Tempo. */
export const titleGrid = (url: string, name: string): Promise<Grid | null> => openTrack(url, name).then((t) => t.grid, () => null);

/** Rechnet Teilung/Überlagerung für den Einsatz ab `position` (s) des Titels. */
async function renderInto(plan: Extract<DropPlan, { kind: 'split' | 'overlay' }>, title: Track, position: number): Promise<TitlePatch> {
  const { pcm, grid, facts } = title, start = nextPhrase(grid, position, DROP_LEAD_S);
  if (start + (planBars(plan) * 240) / grid.bpm > pcm.left.length / pcm.sampleRate) throw new DropError(`„${plan.target.name}“ ist gleich zu Ende – kein Platz mehr für den Drop.`);
  if (plan.kind === 'split') return runSliced(renderSplit({ title: pcm, grid, start, style: plan.style, buildBars: plan.buildBars, dropBars: plan.dropBars, root: rootHz(facts), seed: plan.seed }));
  const source = await openTrack(plan.source.url, plan.source.name);
  return runSliced(renderOverlay({
    title: pcm, grid, start, bars: plan.bars, source: source.pcm, sourceGrid: source.grid,
    sourceStart: sourceEntry(source.facts, source.grid, plan.bars, plan.seed), semitones: keyShift(facts, source.facts) ?? 0, seed: plan.seed,
  }));
}

async function renderPadPlan(plan: Extract<DropPlan, { kind: 'pad' }>): Promise<Pcm> {
  let audio: Pcm | undefined;
  if (plan.sound.url) {
    const buffer = await audioEngine.decodedMusic(plan.sound.url).catch(() => null);
    if (!buffer) throw new DropError(`„${plan.sound.name}“ ist nicht ladbar.`);
    audio = pcmOf(buffer);
  }
  return runSliced(renderPad({ ...plan, sampleRate: audioEngine.getAudioHealth().sampleRate || 48_000, audio }));
}

/** Privat vorhören: genau der Ton, der nach der Freigabe gespielt würde. `position` = aktuelle Stelle des Titels. */
export async function previewDrop(plan: DropPlan, position = 0): Promise<void> {
  if (plan.kind === 'crossfade') throw new DropError('Eine Überblendung lässt sich nicht vorhören.');
  const out = plan.kind === 'pad' ? await renderPadPlan(plan) : await (async () => {
    const title = await openTrack(plan.target.url, plan.target.name);
    return { ...await renderInto(plan, title, position), sampleRate: title.pcm.sampleRate };
  })();
  if (!audioEngine.previewPcm(out.left, out.right, out.sampleRate)) throw new DropError('Zum Vorhören ist gerade keine Leitung frei.');
}

/** Ein Drop, der im Titel liegt und noch kommt oder gerade läuft. */
export interface RunningDrop { id: string; track: TrackType; name: string; start: number; end: number; bar: number }
const running = new Map<string, RunningDrop & { sample: string; undo: () => Promise<void> }>();
const listeners = new Set<() => void>();
let view: RunningDrop[] = [];
const changed = () => { view = [...running.values()]; listeners.forEach((l) => l()); };
export const runningDrops = (): RunningDrop[] => view;
export const subscribeRunningDrops = (cb: () => void): (() => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

/** Drop aus dem Titel nehmen: das Original kommt zurück. */
export function cancelDrop(id: string): void {
  const run = running.get(id);
  if (!run) return;
  running.delete(id);
  void run.undo();
  changed();
}
let watch: ReturnType<typeof setInterval> | null = null;
function watchDrops(): void {
  watch ??= setInterval(() => {
    for (const run of [...running.values()]) {
      const state = audioEngine.deskTitleState(run.track);
      // Vorbei, angehalten (■) oder Titel weg: Original zurück, der Drop klingt kein zweites Mal.
      if (audioEngine.v2LiveSink.assignedSample(run.track) !== run.sample || state.position > run.end + 0.25 || (!state.playing && state.position === 0)) cancelDrop(run.id);
    }
    if (!running.size && watch) { clearInterval(watch); watch = null; }
  }, 250);
}

/** Freigegebenen Drop in den laufenden Titel auf `track` legen. */
async function insertDrop(id: string, plan: Extract<DropPlan, { kind: 'split' | 'overlay' }>, track: TrackType): Promise<void> {
  const sink = audioEngine.v2LiveSink;
  const title = await openTrack(plan.target.url, plan.target.name);
  // Der Titel liegt im Prozessor in der Gerätrate; der Drop muss in derselben Rate entstehen.
  const rate = audioEngine.getAudioHealth().sampleRate || title.pcm.sampleRate;
  const pcm = title.pcm.sampleRate === rate ? title.pcm : (() => {
    const r = resampleSincToRate(title.pcm.left, title.pcm.right, title.pcm.sampleRate, rate);
    return { left: r.left, right: r.right, sampleRate: r.sourceRate };
  })();
  const position = () => Math.max(audioEngine.deskTitleState(track).position, ...[...running.values()].filter((r) => r.track === track).map((r) => r.end));
  let patch = await renderInto(plan, { ...title, pcm }, position());
  // Rechnen hat zu lange gedauert (langsames Gerät): nächste Taktgruppe.
  if (patch.at / rate < audioEngine.deskTitleState(track).position + 0.5) patch = await renderInto(plan, { ...title, pcm }, audioEngine.deskTitleState(track).position + DROP_LEAD_S);
  const sample = sink.assignedSample(track), end = patch.at + patch.left.length;
  if (!sample || audioEngine.getTrackSampleUrl(track) !== plan.target.url || !audioEngine.isMainHolderActive()) throw new DropError(`„${plan.target.name}“ liegt nicht mehr auf dem Pult.`);
  if (!await sink.patchSample(sample, patch.at, patch.left, patch.right)) throw new DropError('Der Titel ist nicht mehr geladen.');
  running.set(id, {
    id, track, sample, name: plan.target.name, start: patch.at / rate, end: end / rate, bar: 240 / title.grid.bpm,
    undo: async () => { await sink.patchSample(sample, patch.at, pcm.left.slice(patch.at, end), pcm.right?.slice(patch.at, end) ?? null); },
  });
  changed();
  watchDrops();
}

let lastPad: { pcm: Pcm; loop: boolean; quantizeBeats: number } | null = null;
/** Zuletzt freigegebenes Pad auf dem Drop-Kanal starten (▶ am Kanal). `false` = noch keins freigegeben. */
export async function playPad(lead?: { track: TrackType; url: string; name: string } | null): Promise<boolean> {
  const pad = lastPad;
  if (!pad || !audioEngine.isMainHolderActive() || !await audioEngine.connectV2LiveOutput()) return false;
  if (!audioEngine.bridgeDecodedSamplesToV2(DROP_BUS, pad.pcm.left, pad.pcm.right, pad.pcm.sampleRate)) return false;
  let alignTo: { channel: TrackType; deck?: 0 | 1; position: number } | null = null;
  const state = lead ? audioEngine.deskTitleState(lead.track) : null;
  if (lead && state?.playing && pad.quantizeBeats > 0) {
    // Auf den Schlag des laufenden Titels; ohne erkennbares Tempo sofort.
    const grid = await titleGrid(lead.url, lead.name);
    if (grid) alignTo = { channel: lead.track, deck: state.deck, position: nextPhrase(grid, audioEngine.deskTitleState(lead.track).position, 0.06, pad.quantizeBeats) };
  }
  const start = () => audioEngine.v2LiveSink.triggerSampleAligned(DROP_BUS, { loop: pad.loop, alignTo });
  // Kein Titel läuft: auf den nächsten Takt des Transports (steht er, sofort).
  if (!alignTo && pad.quantizeBeats >= 4) { audioEngine.scheduleAtNextBar(() => { if (lastPad === pad) start(); }); return true; }
  return start();
}
const stopPad = (): void => { audioEngine.v2LiveSink.stopSample(DROP_BUS); };
export const forgetPad = (): void => { if (lastPad) { lastPad = null; stopPad(); } };

/** Freigegebenen Plan ausführen (Überblendungen fährt das Pult selbst). */
export async function runDrop(id: string, plan: Exclude<DropPlan, { kind: 'crossfade' }>, desk: { track: TrackType | null; lead: { track: TrackType; url: string; name: string } | null }): Promise<void> {
  if (plan.kind === 'pad') {
    // Länge und Schleife richten sich nach dem Tempo, das der führende Titel jetzt wirklich hat.
    const bpm = desk.lead && plan.quantizeBeats > 0
      ? await openTrack(desk.lead.url, desk.lead.name).then((t) => t.grid.bpm * audioEngine.deskTitleState(desk.lead!.track).rate, () => plan.bpm) : plan.bpm;
    lastPad = { pcm: await renderPadPlan({ ...plan, bpm }), loop: plan.loop, quantizeBeats: plan.quantizeBeats };
    if (!await playPad(desk.lead)) throw new DropError('Der Drop-Kanal spielt gerade nicht (kein Ton am Gerät).');
    return;
  }
  if (!desk.track) throw new DropError(`„${plan.target.name}“ liegt nicht mehr auf dem Pult.`);
  await insertDrop(id, plan, desk.track);
}
