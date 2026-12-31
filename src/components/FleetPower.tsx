import React, { useEffect, useState } from 'react';
import type { FleetPowerView } from '../../shared/fleetPower';

type View = FleetPowerView & { creditUsd: number | null; maxEurPerHour: number; action: 'start' | 'stop' | null };

export function fleetPowerLabel(view: View | null): string {
  switch (view?.phase) {
    case 'off': return 'KI-Karten: aus';
    case 'requested': return view.action === 'stop' ? 'KI-Karten: werden ausgeschaltet …' : 'KI-Karten: Start angefordert …';
    case 'starting': return `KI-Karten: starten … ${view.ready} von ${view.total || 8} bereit`;
    case 'running': return `KI-Karten: an (${view.ready} von ${view.total})`;
    case 'stopping': return 'KI-Karten: werden ausgeschaltet …';
    case 'failed': return 'KI-Karten: nicht gestartet';
    default: return 'KI-Karten: warte auf den Wächter …';
  }
}

/**
 * Startknopf der gemieteten KI-Karten (Betreiber 2026-12-31). Mieten kostet Geld, deshalb immer
 * mit Rückfrage; schalten darf nur der Mixer-Halter. Gemietet wird vom Wächter auf edge-1.
 */
export function FleetPower({ mainHolder }: { mainHolder: boolean }): React.ReactElement {
  const [view, setView] = useState<View | null>(null);
  const [ask, setAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const response = await fetch('/api/ai/fleet/power');
        if (response.ok && alive) setView((await response.json()) as View);
      } catch { /* nächster Takt versucht es erneut */ }
    };
    void load();
    const timer = setInterval(() => { void load(); }, 10_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  const phase = view?.phase ?? 'unknown';
  const start = phase === 'off' || phase === 'failed';
  const canStop = phase === 'running' || phase === 'starting';
  const send = async () => {
    setBusy(true);
    setProblem('');
    try {
      const response = await fetch('/api/ai/fleet/power', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: start ? 'start' : 'stop' }),
      });
      const body = (await response.json().catch(() => null)) as (View & { error?: string }) | null;
      if (response.ok && body) setView(body);
      else setProblem(body?.error ?? 'Der Server hat abgelehnt.');
    } catch {
      setProblem('Server nicht erreichbar.');
    }
    setBusy(false);
    setAsk(false);
  };
  const note = problem || view?.message;
  return (
    <div role="group" aria-label="KI-Karten" className="am-power">
      <button type="button" className={`am-mi ${canStop ? 'am-on' : ''}`} disabled={!mainHolder || busy || !(start || canStop)}
        aria-expanded={ask} onClick={() => setAsk((open) => !open)}
        title={mainHolder ? 'Gemietete Grafikkarten für die KI' : 'Schalten darf nur der Mixer-Halter'}>
        <span aria-live="polite">{fleetPowerLabel(view)}</span>
        {(start || canStop) && <b className="am-power-do">{start ? 'Starten' : 'Ausschalten'}</b>}
      </button>
      {ask && (start || canStop) && (
        <div className="am-mi am-power-ask">
          <p>{start
            ? `Karten mieten? Das kostet Geld: zuletzt rund 6 € pro Stunde, nie mehr als ${view?.maxEurPerHour ?? 10} €. ${view?.creditUsd == null ? '' : `Guthaben: ${view.creditUsd.toFixed(2).replace('.', ',')} $. `}Bis alles bereit ist, dauert es etwa 15 Minuten.`
            : 'Alle KI-Karten löschen? Danach kostet nichts mehr, die KI läuft als lokaler Ersatz weiter.'}</p>
          <button type="button" className="am-mi" disabled={busy} onClick={() => { void send(); }}>{start ? 'Ja, mieten' : 'Ja, ausschalten'}</button>
          <button type="button" className="am-mi" disabled={busy} onClick={() => setAsk(false)}>Abbrechen</button>
        </div>
      )}
      {note && <p className="am-mi am-mi-info" role={problem ? 'alert' : undefined}>{note}</p>}
    </div>
  );
}
