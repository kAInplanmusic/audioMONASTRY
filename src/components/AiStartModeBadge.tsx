import React, { useEffect, useState } from 'react';
import { onAiOperatingModeChange } from '../core/ai/aiGate';

interface StartModeView {
  startMode: 'ai-simulation' | 'ai-on' | null;
  aiOnVerified?: boolean;
  health?: string;
  message?: string;
}

/** Text der Anzeige je Startmodus (S2-U, TODO.md Abschnitt 4). */
export function startModeLabel(view: StartModeView | null): string {
  if (!view) return 'KI-START …';
  if (view.startMode === 'ai-simulation') return 'KI: SIMULATION';
  if (view.startMode === 'ai-on') return view.aiOnVerified ? 'KI: AN (GEPRÜFT)' : 'KI: AN GESPERRT';
  return 'KI: KEIN STARTMODUS';
}

/**
 * Zeigt den serverseitigen KI-Startmodus (`GET /api/ai/mode` → `startMode`) an,
 * reine Anzeige ohne Schalter. Lädt neu, wenn sich der Betriebsmodus ändert,
 * damit eine abgelehnte Umschaltung auf „AI on“ sichtbar wird.
 */
export const AiStartModeBadge: React.FC = () => {
  const [view, setView] = useState<StartModeView | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const resp = await fetch('/api/ai/mode');
        const data = (await resp.json().catch(() => ({}))) as { startMode?: StartModeView };
        if (!cancelled) setView(data.startMode ?? { startMode: null, message: 'Startmodus nicht gemeldet' });
      } catch {
        if (!cancelled) setView({ startMode: null, message: 'KI-Status nicht erreichbar' });
      }
    };
    void load();
    // Erst nach der Server-Spiegelung neu laden (best-effort POST in aiMode.ts).
    const off = onAiOperatingModeChange(() => { setTimeout(() => { void load(); }, 1500); });
    return () => { cancelled = true; off(); };
  }, []);
  const blocked = view?.startMode === 'ai-on' && !view.aiOnVerified;
  return (
    <span
      data-testid="ai-start-mode"
      title={view?.message ?? ''}
      className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-full border text-[9px] font-mono tracking-widest ${
        blocked ? 'border-amber-500/40 text-amber-300 bg-amber-500/5'
        : view?.startMode === 'ai-on' ? 'border-emerald-500/40 text-emerald-300 bg-emerald-500/5'
        : 'border-neutral-700 text-neutral-400'
      }`}
    >
      {startModeLabel(view)}
    </span>
  );
};
