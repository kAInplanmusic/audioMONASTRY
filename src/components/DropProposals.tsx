/**
 * dropMONK · Vorschläge für den DJ. Entstehen von selbst aus dem, was auf dem Pult läuft
 * (regelbasiert, ohne KI), liegen sofort in der Session und spielen erst nach dem Ja des DJ.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useSamples } from '../context/SampleContext';
import { useDropContext } from '../context/DropContext';
import { padSoundOf, positionAt, proposeDrops, type DropSource } from '../core/drop/dropPlanner';
import { onDropRequest, type DropRequest, type DropRequestResult } from '../core/drop/dropRequests';
import type { HandoffEntry } from '../core/session/djHandoff';
import { loadMusicCatalog } from '../data/musicCatalog';
import { analyzeMusic, readStoredAnalysis } from '../utils/audioAnalyzer';
import { audioEngine } from '../utils/audioEngine';
import { proposeDrop, useDjHandoff, withdrawDrop } from '../utils/djHandoffClient';
import { isPluginSettingsHolder } from '../utils/pluginSettings';
import { AmCard, AmToggle } from './am/amUi';
import { handoffStatusText, previewEntry } from './ForDjList';

const COUNT = 4;
/** Pause zwischen zwei selbst erzeugten Runden (ms). */
const PAUSE = 20_000;
const newSeed = () => crypto.getRandomValues(new Uint32Array(1))[0];
const isSong = (e: HandoffEntry) => e.origin === 'drop' && (e.plan?.kind === 'split' || e.plan?.kind === 'overlay');

export const DropProposals = React.memo(function DropProposals() {
  const { entries, desk } = useDjHandoff();
  const { samples } = useSamples();
  const { autoDrops, setAutoDrops } = useDropContext();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [hearing, setHearing] = useState<string | null>(null);
  const mine = entries.filter((e) => e.origin === 'drop');
  const open = mine.filter((e) => e.status === 'open' && isSong(e));
  const live = desk?.titles.filter((t) => t.playing) ?? [];

  // Serverzeit des Pultstands an der eigenen, sprungfreien Uhr weiterzählen.
  const seen = useRef(0);
  useLayoutEffect(() => { seen.current = performance.now(); }, [desk]);
  const deskNow = useCallback(() => (desk?.at ?? 0) + performance.now() - seen.current, [desk]);

  /** Stems aus der Bibliothek dürfen auf das Lied fallen, sobald ihr Tempo bekannt ist. */
  const stems: DropSource[] = samples.filter((s) => s.url && !s.url.startsWith('blob:') && /stem/i.test(s.type)).slice(-6).map((s) => ({ url: s.url as string, name: s.name }));

  const lock = useRef(false);
  const lastRound = useRef(-PAUSE);
  /** Titel auf dem Pult, deren Analyse hier noch läuft: erst mit ihnen gibt es auch Überlagerungen. */
  const waiting = useRef(new Set<string>());
  const propose = async (only?: DropSource): Promise<DropRequestResult> => {
    if (lock.current) return { ok: false, reason: 'Es wird schon gerechnet.' };
    if (!live.length) return { ok: false, reason: 'Auf dem Pult läuft kein Titel.' };
    if (!live.some((t) => readStoredAnalysis(t.url))) return { ok: false, reason: 'Der Titel wird noch analysiert.' };
    lock.current = true;
    setBusy(true);
    lastRound.current = performance.now();
    try {
      let drafts = proposeDrops({ desk, now: deskNow(), facts: readStoredAnalysis, library: only ? [only] : stems, seed: newSeed(), count: COUNT });
      if (only) drafts = drafts.filter((d) => d.plan.kind === 'overlay' && d.plan.source.url === only.url);
      let proposed = 0, reason = only ? `„${only.name}“ passt in Tempo oder Tonart nicht zum laufenden Titel.` : 'Für diesen Titel geht gerade kein Drop (Tempo unklar oder gleich zu Ende).';
      for (const d of drafts) {
        const r = await proposeDrop(d);
        if (r.entry) proposed += 1; else { reason = r.error ?? reason; break; }
      }
      return proposed ? { ok: true, proposed } : { ok: false, reason };
    } finally { lock.current = false; setBusy(false); }
  };
  const proposeRef = useRef(propose);
  const openRef = useRef(open);
  useLayoutEffect(() => { proposeRef.current = propose; openRef.current = open; });

  // Von selbst: solange etwas läuft und nichts offen ist, entsteht eine neue Runde.
  useEffect(() => {
    if (!autoDrops) return;
    const round = () => {
      if (!isPluginSettingsHolder('drop') || openRef.current.length || waiting.current.size || performance.now() - lastRound.current < PAUSE) return;
      void proposeRef.current().then((r) => setText(r.ok ? '' : r.reason ?? ''));
    };
    round();
    const t = window.setInterval(round, 2000);
    return () => window.clearInterval(t);
  }, [autoDrops]);

  // Tempo und Tonart fehlen noch: hier nachrechnen, laufende Titel zuerst.
  const factUrls = [...new Set([...live, ...(desk?.titles ?? []), ...stems].map((s) => s.url))].join('\n');
  useLayoutEffect(() => {
    if (!autoDrops || !factUrls) return;
    let off = false;
    const pending = waiting.current;
    const todo = factUrls.split('\n').filter((url) => !readStoredAnalysis(url));
    for (const url of todo) if (desk?.titles.some((t) => t.url === url)) pending.add(url);
    void (async () => { for (const url of todo) { if (off) return; await analyzeMusic(url).catch(() => null); pending.delete(url); } })();
    return () => { off = true; pending.clear(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `factUrls` enthält die Titel des Pults
  }, [autoDrops, factUrls]);

  const fresh = async () => {
    for (const e of openRef.current) await withdrawDrop(e.id);
    const r = await proposeRef.current();
    setText(r.ok ? '' : r.reason ?? '');
  };
  // Befehle (Sprache, aiMONK, Adapter) gehen denselben Weg.
  useEffect(() => onDropRequest(async (request: DropRequest) => {
    if (!isPluginSettingsHolder('drop')) return { ok: false, reason: 'Nur der Halter von dropMONK darf Drops vorschlagen.' };
    if (request.kind === 'audio') {
      const bpm = audioEngine.getBpm(), name = request.name || 'Drop aus der Bibliothek';
      const sound = padSoundOf({ id: request.url, name, description: '', category: 'custom', parameterSequence: [], buildupTime: 0, dropDuration: 960_000 / bpm, quantization: '1bar' }, bpm, request.url);
      const r = await proposeDrop({ title: name, detail: 'aus der Bibliothek', plan: { kind: 'pad', seed: 1, bpm, sound, pitch: 0, level: 1, length: 1, loop: false, quantizeBeats: 4 } });
      return r.entry ? { ok: true, proposed: 1 } : { ok: false, reason: r.error };
    }
    if (!request.query) return proposeRef.current();
    const q = request.query.toLowerCase(), track = (await loadMusicCatalog()).find((t) => `${t.name} ${t.artist}`.toLowerCase().includes(q));
    if (!track) return { ok: false, reason: `„${request.query}“ steht nicht in der Bibliothek.` };
    await analyzeMusic(track.url);
    return proposeRef.current({ url: track.url, name: track.name });
  }), []);

  const heard = useRef(false);
  useEffect(() => () => { if (heard.current) audioEngine.stopPreview(); }, []);
  const hear = async (e: HandoffEntry) => {
    const on = hearing !== e.id;
    audioEngine.stopPreview();
    heard.current = on;
    setHearing(on ? e.id : null);
    if (!on) return;
    try { await previewEntry(e, (channel) => { const t = desk?.titles.find((x) => x.channel === channel); return t && desk ? positionAt(desk, t, deskNow()) : 0; }); setText(''); }
    catch (err) { setHearing(null); setText((err as Error).message); }
  };
  return (
    <AmCard title="Für den DJ" style={{ flex: 1, minWidth: 340 }} right={(
      <span className="am-a-inline">
        <AmToggle on={autoDrops} onClick={() => setAutoDrops(!autoDrops)} ariaLabel="Vorschläge automatisch" title="Neue Vorschläge von selbst erzeugen">AUTO</AmToggle>
        <button type="button" className="am-btn" disabled={busy} onClick={() => void fresh()}>{busy ? '…' : 'Neue Vorschläge'}</button>
      </span>
    )}>
      <div className="am-fordj" data-testid="drop-proposals" style={{ border: 0, padding: 0 }}>
        {mine.length ? <ul>{[...mine].reverse().map((e) => (
          <li key={e.id} className={`am-fordj-row${e.status === 'open' ? '' : ' am-done'}`} data-status={e.status}>
            <span className="am-a-ell" title={`${e.title} – ${e.detail}`}><b>{e.title}</b><small>{e.detail} · {e.status === 'open' ? 'wartet auf den DJ' : handoffStatusText(e)}</small></span>
            {e.status === 'open' ? (<>
              {e.plan?.kind === 'crossfade' ? null : <button type="button" className={`am-btn${hearing === e.id ? ' am-on' : ''}`} aria-pressed={hearing === e.id} title="Nur auf deinem Gerät" onClick={() => void hear(e)}>{hearing === e.id ? '■' : '▶'} Vorhören</button>}
              <button type="button" className="am-btn" aria-label={`${e.title} zurückziehen`} onClick={() => void withdrawDrop(e.id)}>✕</button>
            </>) : null}
          </li>
        ))}</ul> : null}
        <span className="am-hint" role="status">{text || (live.length ? (open.length ? 'Der DJ hört vor und entscheidet. Ohne sein Ja spielt nichts.' : '') : 'Auf dem Pult läuft kein Titel – Vorschläge kommen, sobald etwas spielt.')}</span>
      </div>
    </AmCard>
  );
});
