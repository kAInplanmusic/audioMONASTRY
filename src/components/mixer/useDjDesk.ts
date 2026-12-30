/** „Für den DJ“ am Pult: meldet, was gerade läuft, und führt aus, was der DJ annimmt. */
import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { MusicTrack } from '../../data/musicLibrary';
import type { DeskTrack } from '../../types';
import { nextPhrase } from '../../core/drop/dropRender';
import { onDeskFade, type DeskFadeRequest } from '../../core/mixer/deskFade';
import { deskLoadMessage, loadTitleOnDesk } from '../../core/mixer/deskLoad';
import type { DeskNowTitle, DropPlan, HandoffEntry } from '../../core/session/djHandoff';
import { audioEngine } from '../../utils/audioEngine';
import { handoffError, onAcceptHandoff } from '../../utils/djHandoffClient';
import { runDrop, titleGrid } from '../../utils/dropPlayer';
import { flushPluginSettings } from '../../utils/pluginSettings';
import { webRTCManager } from '../../utils/WebRTCManager';

/** Vorlauf bis zum Einsatz eines Übergangs (s): Zeit, ihn dem Audio-Takt zu übergeben. */
const START_LEAD_S = 0.5;

/** Zugriff auf den aktuellen Pultstand (nie auf einen Stand aus einem alten Zeichnen). */
export interface DjDeskAccess {
  channel: (i: number) => { fader: number; track: DeskTrack; gain: number; title: MusicTrack | null };
  masterChannel: () => number;
  setFader: (i: number, fader: number) => void;
  master: () => number;
  setMaster: (level: number) => void;
  /** Das Ja zu einem Pad nimmt dropMONK wieder in den Main. */
  takeDrop: () => void;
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
      if (!t) return [];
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
    return channels().flatMap(({ title: t, track, gain }, i) => (t && audioEngine.deskTitleState(track).playing
      ? [{ track, url: t.url, name: t.name, w: i === master ? 9 : gain }] : [])).sort((a, b) => b.w - a.w)[0] ?? null;
  };
  const fading = useRef<{ stop: () => void } | null>(null);
  useEffect(() => () => fading.current?.stop(), []);
  /**
   * Überblendung über die beiden Kanal-Fader. Der neue Titel beginnt so, dass sein nächster Schlag auf
   * den Anfang der Taktgruppe des laufenden fällt; den Einsatz setzt der Audio-Takt, nicht diese Uhr.
   * Greift der DJ einen der Fader selbst, gehört er wieder ihm.
   */
  const crossfade = async (plan: Extract<DropPlan, { kind: 'crossfade' }>): Promise<void> => {
    fading.current?.stop();
    let timer = 0, over = false;
    const stop = () => { if (over) return; over = true; window.clearInterval(timer); fading.current = null; flushPluginSettings('mixer'); };
    fading.current = { stop };
    const [a, b] = [plan.from.channel, plan.to.channel], at = (i: number) => desk.current.channel(i), ta = at(a).track, tb = at(b).track;
    const [grid, next] = await Promise.all([titleGrid(plan.from.url, plan.from.name), titleGrid(plan.to.url, plan.to.name)]);
    if (over) return;
    const state = audioEngine.deskTitleState(ta), incoming = audioEngine.deskTitleState(tb);
    const running = state.playing && grid ? { grid, position: nextPhrase(grid, state.position, START_LEAD_S * state.rate, 4) } : null;
    const wait = running ? (running.position - state.position) / state.rate : 0;
    const length = (plan.bars * 240) / ((grid?.bpm ?? audioEngine.getBpm()) * (state.playing ? state.rate : 1));
    // So lange läuft der neue Titel bis zu seinem nächsten Schlag.
    const pickup = running && next ? Math.min(wait, (nextPhrase(next, incoming.position, 0, 1) - incoming.position) / incoming.rate) : 0;
    const start = performance.now() + wait * 1000, a0 = at(a).fader;
    let b0 = at(b).fader, setA = a0, setB = b0, begun = false;
    const goal = Math.max(b0, a0);
    timer = window.setInterval(() => {
      const now = performance.now();
      if (!webRTCManager.isMainOutOwner || at(a).fader !== setA || at(b).fader !== setB || at(a).title?.url !== plan.from.url || at(b).title?.url !== plan.to.url) { stop(); return; }
      if (!begun && now >= start - (pickup + START_LEAD_S / 2) * 1000) {
        begun = true;
        // Der neue Titel kommt von unten; läuft er schon, bleibt sein Fader der Anfang.
        if (!audioEngine.deskTitleState(tb).playing) {
          b0 = setB = 0; desk.current.setFader(b, 0);
          audioEngine.triggerDesk(tb, 0.9, running ? { track: ta, position: running.position - pickup * state.rate } : undefined);
        }
      }
      if (now < start) return;
      const p = Math.min(1, (now - start) / 1000 / length);
      setA = a0 * Math.cos((p * Math.PI) / 2); setB = b0 + (goal - b0) * Math.sin((p * Math.PI) / 2);
      desk.current.setFader(a, setA); desk.current.setFader(b, setB);
      if (p < 1) return;
      stop();
      audioEngine.stopDesk(ta);
    }, 40);
  };
  /** Befehl „einblenden“: Main- oder Kanalfader gleichmäßig hoch bis zur Grundstellung. Eigener Griff des DJ beendet es. */
  const fadeIn = ({ seconds, channel }: DeskFadeRequest): string | null => {
    if (!webRTCManager.isMainOutOwner) return 'Nur wer den Mixer hält, kann einblenden.';
    const goal = channel === undefined ? 0.8 : 0.75, name = channel === undefined ? 'Main' : `Kanal ${channel + 1}`;
    const get = () => (channel === undefined ? desk.current.master() : desk.current.channel(channel).fader);
    const from = get();
    if (from >= goal - 0.005) return `${name} steht schon oben.`;
    fading.current?.stop();
    const start = performance.now();
    let last = from;
    const stop = () => { window.clearInterval(timer); fading.current = null; flushPluginSettings('mixer'); };
    const timer = window.setInterval(() => {
      const now = performance.now(), p = Math.min(1, (now - start) / 1000 / seconds);
      if (!webRTCManager.isMainOutOwner || Math.abs(get() - last) > 1e-6) { stop(); return; }
      last = from + (goal - from) * p;
      if (channel === undefined) desk.current.setMaster(last); else desk.current.setFader(channel, last);
      if (p >= 1) stop();
    }, 40);
    fading.current = { stop };
    return null;
  };
  const fadeRef = useRef(fadeIn);
  useLayoutEffect(() => { fadeRef.current = fadeIn; });
  useEffect(() => onDeskFade((req) => fadeRef.current(req)), []);
  /** Ja des DJ: erst entscheidet der Server (einmal), dann spielt das Pult. */
  const acceptEntry = async (entry: HandoffEntry): Promise<string | null> => {
    if (!webRTCManager.isMainOutOwner) return handoffError('not-dj');
    if (entry.audio) {
      const { url, name } = entry.audio;
      const loaded = loadTitleOnDesk({ track: { id: entry.audio.sampleId ?? url, name, artist: '', url } });
      return deskLoadMessage(`„${name}“`, loaded);
    }
    publishDesk();
    const r = await webRTCManager.requestHandoff('decide', { id: entry.id, accept: true });
    const plan = r.entry?.plan;
    if (!r.ok || !plan) return handoffError(r.reason);
    if (plan.kind === 'pad') desk.current.takeDrop();
    if (plan.kind === 'crossfade') { void crossfade(plan); return null; }
    try {
      await runDrop(entry.id, plan, { track: 'target' in plan ? desk.current.channel(plan.target.channel).track : null, lead: leadTitle() });
      return null;
    } catch (e) { return (e as Error).message; }
  };
  const acceptRef = useRef(acceptEntry);
  useLayoutEffect(() => { acceptRef.current = acceptEntry; });
  useEffect(() => onAcceptHandoff((entry) => acceptRef.current(entry)), []);
  const positionOf = useCallback((channel: number) => audioEngine.deskTitleState(desk.current.channel(channel).track).position, []);
  const publishRef = useRef(publishDesk);
  useLayoutEffect(() => { publishRef.current = publishDesk; });
  useEffect(() => {
    const t = window.setInterval(() => { if (webRTCManager.isMainOutOwner) publishRef.current(); }, 300);
    return () => window.clearInterval(t);
  }, []);
  return { positionOf, leadTitle };
}
