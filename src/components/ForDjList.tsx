/** „Für den DJ“ am Pult: Drop-Vorschläge und erzeugtes Audio vorhören, annehmen, ablehnen. */
import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { HandoffEntry } from '../core/session/djHandoff';
import { personLabel, useSessionPeople } from '../core/session/sessionPeople';
import { audioEngine } from '../utils/audioEngine';
import { cancelDrop, previewDrop, runningDrops, subscribeRunningDrops } from '../utils/dropPlayer';
import { acceptHandoff, handoffError, useDjHandoff } from '../utils/djHandoffClient';
import { webRTCManager } from '../utils/WebRTCManager';

const ORIGIN = { drop: 'dropMONK', voice: 'voiceMONK', song: 'songMONK' } as const;
const STATUS = { open: '', approved: 'angenommen', rejected: 'abgelehnt', expired: 'verfallen', withdrawn: 'zurückgezogen' } as const;
export const handoffStatusText = (e: HandoffEntry): string => STATUS[e.status] + (e.reason ? `: ${e.reason}` : '');

/** Private Hörprobe eines Eintrags; `position` = Stelle des Titels, für den der Drop gedacht ist. */
export async function previewEntry(e: HandoffEntry, position: (channel: number) => number): Promise<void> {
  if (e.audio) audioEngine.previewSample('channel8', undefined, e.audio.url);
  else if (e.plan) await previewDrop(e.plan, 'target' in e.plan ? position(e.plan.target.channel) : 0);
}

export const ForDjList = React.memo(function ForDjList({ position }: { position: (channel: number) => number }) {
  const { entries } = useDjHandoff();
  const people = useSessionPeople();
  const running = useSyncExternalStore(subscribeRunningDrops, runningDrops, runningDrops);
  const [busy, setBusy] = useState<string | null>(null);
  const [hearing, setHearing] = useState<string | null>(null);
  const [text, setText] = useState('');
  // Anzeige „in … s“ läuft nur, solange ein Drop im Titel liegt.
  const [, tick] = useState(0);
  useEffect(() => {
    if (!running.length) return;
    const t = window.setInterval(() => tick((n) => n + 1), 500);
    return () => window.clearInterval(t);
  }, [running]);
  const heard = useRef<string | null>(null);
  useEffect(() => () => { if (heard.current) audioEngine.stopPreview(); }, []);
  const hear = async (e: HandoffEntry) => {
    const on = hearing !== e.id;
    audioEngine.stopPreview();
    heard.current = on ? e.id : null;
    setHearing(heard.current);
    if (!on) return;
    try { await previewEntry(e, position); setText(''); }
    catch (err) { heard.current = null; setHearing(null); setText((err as Error).message); }
  };
  const run = async (e: HandoffEntry, job: () => Promise<string | null>) => {
    if (busy) return;
    setBusy(e.id);
    if (hearing === e.id) { audioEngine.stopPreview(); heard.current = null; setHearing(null); }
    try { setText(await job() ?? ''); } catch (err) { setText((err as Error).message); } finally { setBusy(null); }
  };
  const reject = async (e: HandoffEntry) => {
    const r = await webRTCManager.requestHandoff('decide', { id: e.id, accept: false });
    return r.ok ? null : handoffError(r.reason);
  };
  const rows = [...entries].reverse();
  return (
    <section className="am-fordj" aria-label="Für den DJ" data-testid="for-dj">
      <span className="am-lbl">Für den DJ</span>
      {running.map((r) => {
        const s = audioEngine.deskTitleState(r.track), wait = Math.ceil((r.start - s.position) / (s.rate || 1));
        return (
          <div key={r.id} className="am-fordj-row am-on" role="status">
            <span className="am-a-ell"><b>Drop in {r.name}</b> · {wait > 0 ? `in ${wait} s` : 'läuft'}</span>
            <button type="button" className="am-btn" onClick={() => cancelDrop(r.id)}>Abbrechen</button>
          </div>
        );
      })}
      {rows.length ? <ul>{rows.map((e) => (
        <li key={e.id} className={`am-fordj-row${e.status === 'open' ? '' : ' am-done'}`} data-status={e.status}>
          <span className="am-a-ell" title={`${e.title} – ${e.detail}`}><b>{e.title}</b><small>{ORIGIN[e.origin]} · {personLabel(e.by, people)} · {e.detail}{e.status === 'open' ? '' : ` · ${handoffStatusText(e)}`}</small></span>
          {e.status === 'open' ? (<>
            {e.plan?.kind === 'crossfade' ? null : <button type="button" className={`am-btn${hearing === e.id ? ' am-on' : ''}`} aria-pressed={hearing === e.id} title="Nur auf deinem Gerät" onClick={() => void hear(e)}>{hearing === e.id ? '■ Vorhören' : '▶ Vorhören'}</button>}
            <button type="button" className="am-btn am-pri" disabled={busy !== null} onClick={() => void run(e, () => acceptHandoff(e))}>{busy === e.id ? '…' : e.audio ? 'Auf freien Kanal' : 'Annehmen'}</button>
            <button type="button" className="am-btn" disabled={busy !== null} aria-label={`${e.title} ablehnen`} onClick={() => void run(e, () => reject(e))}>✕</button>
          </>) : null}
        </li>
      ))}</ul> : <span className="am-hint">Drops von dropMONK und fertige Stimmen oder Songs erscheinen hier.</span>}
      {text ? <span className="am-hint" role="alert">{text}</span> : null}
    </section>
  );
});
