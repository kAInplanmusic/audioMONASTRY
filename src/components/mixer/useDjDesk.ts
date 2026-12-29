/** „Für den DJ“ am Pult: meldet, was gerade läuft, und führt aus, was der DJ annimmt. */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { MusicTrack } from '../../data/musicLibrary';
import type { TrackType } from '../../types';
import { roughGrid } from '../../core/drop/dropPlanner';
import { nextPhrase } from '../../core/drop/dropRender';
import { deskLoadMessage, loadTitleOnDesk } from '../../core/mixer/deskLoad';
import type { DeskNowTitle, DropPlan, HandoffEntry } from '../../core/session/djHandoff';
import { readStoredAnalysis } from '../../utils/audioAnalyzer';
import { audioEngine } from '../../utils/audioEngine';
import { handoffError, onAcceptHandoff } from '../../utils/djHandoffClient';
import { runDrop } from '../../utils/dropPlayer';
import { flushPluginSettings } from '../../utils/pluginSettings';
import { webRTCManager } from '../../utils/WebRTCManager';

/** Zugriff auf den aktuellen Pultstand (nie auf einen Stand aus einem alten Zeichnen). */
export interface DjDeskAccess {
  channel: (i: number) => { input: string; fader: number; track: TrackType | null; gain: number; title: MusicTrack | null };
  masterChannel: () => number;
  setFader: (i: number, fader: number) => void;
  putDrop: (i: number) => void;
}

export function useDjDesk(access: DjDeskAccess) {
  const desk = useRef(access);
  useLayoutEffect(() => { desk.current = access; });
  const channels = () => Array.from({ length: 8 }, (_, i) => desk.current.channel(i));
  const deskSent = useRef({ key: '', at: 0, titles: [] as DeskNowTitle[] });
  /** Titel auf dem Pult an den Server (Grundlage der Drop-Vorschläge): bei Wechsel, Sprung, sonst alle 5 s. */
  const publishDesk = () => {
    const now = performance.now(), sent = deskSent.current;
    const titles = channels().flatMap(({ title: t, track }, channel): DeskNowTitle[] => {
      if (!t || !track) return [];
      const { playing: on, position, rate } = audioEngine.deskTitleState(track);
      return [{ channel, url: t.url, name: t.name, playing: on, position, rate }];
    });
    const key = titles.map((t) => `${t.channel}|${t.url}|${t.playing}|${t.rate.toFixed(3)}`).join('\n');
    const jumped = titles.some((t, i) => Math.abs(t.position - (sent.titles[i]?.position ?? 0) - (t.playing ? ((now - sent.at) / 1000) * t.rate : 0)) > 1);
    if (key === sent.key && now - sent.at < 5000 && !jumped) return;
    deskSent.current = { key, at: now, titles };
    webRTCManager.publishDeskNow({ bpm: audioEngine.getBpm(), titles });
  };
  /** Titel, an dessen Takt sich ein Pad hängt: Master-Deck, sonst der lauteste laufende. */
  const leadTitle = () => {
    const master = desk.current.masterChannel();
    return channels().flatMap(({ title: t, track, gain }, i) => (t && track && audioEngine.deskTitleState(track).playing
      ? [{ track, url: t.url, name: t.name, w: i === master ? 9 : gain }] : [])).sort((a, b) => b.w - a.w)[0] ?? null;
  };
  const fading = useRef<{ stop: () => void } | null>(null);
  useEffect(() => () => fading.current?.stop(), []);
  /** Überblendung über die beiden Kanal-Fader. Greift der DJ einen davon selbst, gehört er wieder ihm. */
  const crossfade = (plan: Extract<DropPlan, { kind: 'crossfade' }>): void => {
    fading.current?.stop();
    const [a, b] = [plan.from.channel, plan.to.channel], at = (i: number) => desk.current.channel(i), ta = at(a).track, tb = at(b).track;
    if (!ta || !tb) return;
    const facts = readStoredAnalysis(plan.from.url), grid = facts && roughGrid(facts), state = audioEngine.deskTitleState(ta);
    const wait = grid && state.playing ? (nextPhrase(grid, state.position, 0.1, 4) - state.position) / state.rate : 0;
    const length = (plan.bars * 240) / ((grid?.bpm ?? audioEngine.getBpm()) * (state.playing ? state.rate : 1));
    const start = performance.now() + wait * 1000, a0 = at(a).fader;
    let b0 = at(b).fader, setA = a0, setB = b0, begun = false, sent = 0;
    const goal = Math.max(b0, a0);
    const stop = () => { window.clearInterval(timer); fading.current = null; flushPluginSettings('mixer'); };
    const timer = window.setInterval(() => {
      const now = performance.now();
      if (!webRTCManager.isMainOutOwner || at(a).fader !== setA || at(b).fader !== setB || at(a).title?.url !== plan.from.url || at(b).title?.url !== plan.to.url) { stop(); return; }
      if (now < start) return;
      if (!begun) {
        begun = true;
        // Der neue Titel kommt von unten; läuft er schon, bleibt sein Fader der Anfang.
        if (!audioEngine.deskTitleState(tb).playing) { b0 = setB = 0; desk.current.setFader(b, 0); audioEngine.triggerDesk(tb, 0.9); }
      }
      const p = Math.min(1, (now - start) / 1000 / length);
      setA = a0 * Math.cos((p * Math.PI) / 2); setB = b0 + (goal - b0) * Math.sin((p * Math.PI) / 2);
      desk.current.setFader(a, setA); desk.current.setFader(b, setB);
      // Der Session-Stand ist sonst entprellt: Main bekäme den Verlauf erst am Ende.
      if (now - sent > 100) { sent = now; flushPluginSettings('mixer'); }
      if (p < 1) return;
      stop();
      audioEngine.stopDesk(ta);
    }, 40);
    fading.current = { stop };
  };
  /** Ja des DJ: erst entscheidet der Server (einmal), dann spielt das Pult. */
  const acceptEntry = async (entry: HandoffEntry): Promise<string | null> => {
    if (!webRTCManager.isMainOutOwner) return handoffError('not-dj');
    if (entry.audio) {
      const { url, name } = entry.audio;
      const loaded = loadTitleOnDesk({ track: { id: entry.audio.sampleId ?? url, name, artist: '', url } });
      return deskLoadMessage(`„${name}“`, loaded);
    }
    if (entry.plan?.kind === 'pad' && !channels().some((c) => c.input === 'drop')) {
      const free = channels().findIndex((c) => c.input === '');
      if (free < 0) return 'Kein Kanal frei für dropMONK – nimm erst einen Eingang vom Pult.';
      desk.current.putDrop(free);
    }
    publishDesk();
    const r = await webRTCManager.requestHandoff('decide', { id: entry.id, accept: true });
    const plan = r.entry?.plan;
    if (!r.ok || !plan) return handoffError(r.reason);
    if (plan.kind === 'crossfade') { crossfade(plan); return null; }
    try {
      await runDrop(entry.id, plan, { track: 'target' in plan ? desk.current.channel(plan.target.channel).track : null, lead: leadTitle() });
      return null;
    } catch (e) { return (e as Error).message; }
  };
  const acceptRef = useRef(acceptEntry);
  useLayoutEffect(() => { acceptRef.current = acceptEntry; });
  useEffect(() => onAcceptHandoff((entry) => acceptRef.current(entry)), []);
  const positionOf = useCallback((channel: number) => {
    const { track } = desk.current.channel(channel);
    return track ? audioEngine.deskTitleState(track).position : 0;
  }, []);
  const publishRef = useRef(publishDesk);
  useLayoutEffect(() => { publishRef.current = publishDesk; });
  useEffect(() => {
    const t = window.setInterval(() => { if (webRTCManager.isMainOutOwner) publishRef.current(); }, 300);
    return () => window.clearInterval(t);
  }, []);
  return { positionOf, leadTitle };
}
