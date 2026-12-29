import { useCallback, useRef, useState } from 'react';
import { moaAgent, type MoaStep } from '../core/ai/MoaAgent';
import { requestDawPlan } from '../core/ai/clientDawExecutor';
import { PLUGIN_COMMAND_IDS } from '../core/voice/pluginCommandRegistry';
import { moaHistory } from '../core/ai/MoaHistory';
import { routeModuleState } from '../core/pluginAudioRouter';
import { exportPluginPreset, importPluginPreset, isPluginSettingsHolder } from '../utils/pluginSettings';
import { pickUserTextFile, PRESET_FILE_TYPE, saveTextToUserFile } from '../utils/userExport';

// --------------------------------------------------------------------------- //
// Gemeinsame Terminal-Bausteine (AD-N1/D5): MOA-Runner + Terminal-Rahmen.
// --------------------------------------------------------------------------- //

export interface MoaRunOptions {
  pluginId: string;
  withMeta?: boolean;
  maxResults?: number;
  /** P0-2/P0-8 Routing nur im Dock aktiv (Terminal verhält sich wie bisher). */
  withRouting?: boolean;
  /** Wird im finally-Zweig aufgerufen (z. B. Eingabefeld leeren). */
  onSettled?: () => void;
  typedExecutor?: boolean;
}

export function useMoaRun({
  pluginId,
  withMeta = false,
  maxResults = 20,
  withRouting = false,
  onSettled,
  typedExecutor=false,
}: MoaRunOptions) {
  const [results, setResults] = useState<string[]>([]);
  const [meta, setMeta] = useState('');
  const [busy, setBusy] = useState(false);
  // RT-AUDIT-P1-015: Token-Strom des Planungsaufrufs, live in der UI. Tokens
  // werden gesammelt und höchstens alle 50 ms in den State geschrieben – ein
  // Render pro Token wäre bei 50–100 Tokens/s unnötige Last auf dem UI-Thread.
  const [live, setLive] = useState('');
  const liveRef = useRef('');
  const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flushLive = useCallback(() => {
    flushTimer.current = null;
    setLive(liveRef.current);
  }, []);
  const onToken = useCallback((token: string) => {
    liveRef.current += token;
    if (!flushTimer.current) flushTimer.current = setTimeout(flushLive, 50);
  }, [flushLive]);

  const run = useCallback(async (input: string) => {
    const clean = input.trim();
    if (!clean || busy) return;
    setBusy(true);
    liveRef.current = '';
    setLive('');
    const started = Date.now();
    try {
      const plan = typedExecutor ? await requestDawPlan(clean) : await moaAgent.plan(clean, '', '', undefined, onToken);
      const steps: MoaStep[] = plan.steps.length
        ? plan.steps
        : [{ pluginId: 'ai', command: clean, prompt: clean }];
      const executable=steps.filter(step=>{
        const target=step.pluginId==='transport' ? 'mixer' : step.pluginId;
        return !typedExecutor || !PLUGIN_COMMAND_IDS.includes(target) || ['ai','perfor'].includes(target)
          || step.command==='status' || isPluginSettingsHolder(target);
      });
      const executed = await moaAgent.executePlan({ ...plan, steps:executable }, 'localUser');
      for (const step of steps.filter(item=>!executable.includes(item))) {
        executed.push({step,pluginId:step.pluginId,handled:false,error:'Plugin zuerst selbst übernehmen; fremde Plugins bleiben gesperrt.'});
      }
      const lines = executed.map((r) => {
        // P0-2/P0-8: geplante Plugin-Aktionen wirklich ins Audio-Routing geben.
        if (withRouting && plan.provider !== 'local-rules' && r.handled && r.pluginId) {
          // Nur der Befehlsname zählt: „an“/„aus“ stecken auch in channel(3) oder einem Sprechtext.
          const action = String(r.step.command ?? '').split('(')[0].trim().toLowerCase();
          if (action === 'activate') routeModuleState(r.pluginId, 'AUTO_AI');
          if (action === 'deactivate') routeModuleState(r.pluginId, 'OFF');
        }
        return `${r.handled ? '✓' : '✗'} ${r.pluginId || r.step.pluginId}: ${r.step.command}${r.error ? ` (${r.error})` : ''}`;
      });
      if (withMeta) setMeta(`Provider: ${plan.provider} · Dauer: ${Date.now() - started} ms`);
      setResults((prev) => [...lines, ...prev].slice(0, maxResults));
      moaHistory.add({ pluginId, task: clean, provider: plan.provider, results: lines, at: Date.now() });
    } catch (e) {
      if (withMeta) setMeta(`Provider: FEHLER · Dauer: ${Date.now() - started} ms`);
      setResults((prev) => [`✗ ${e instanceof Error ? e.message : String(e)}`, ...prev].slice(0, maxResults));
    } finally {
      if (flushTimer.current) clearTimeout(flushTimer.current);
      flushTimer.current = null;
      liveRef.current = '';
      setLive('');
      setBusy(false);
      onSettled?.();
    }
  }, [busy, pluginId, withMeta, maxResults, withRouting, onSettled, onToken,typedExecutor]);

  return { run, results, meta, busy, live };
}

// --------------------------------------------------------------------------- //
// STORE-P1-001: Preset als Datei exportieren/importieren – für alle Plugins.
// Ausnahme „eigene Presets" (AGENTS.md §2.2): nur per Nutzeraktion, Datei-
// Dialoge ausschließlich über src/utils/userExport.ts. Import nur mit Lock,
// geschrieben wird über den Plugin-Settings-Pfad (Server bleibt Wahrheit).
// Eingebunden im gemeinsamen Plugin-Streifen (RackRow) und im TerminalFrame.
// --------------------------------------------------------------------------- //

export interface PluginPresetFileControlsProps {
  pluginId: string;
  /** Anzeigename im Preset/Label. */
  name?: string;
  /** Hält dieser Nutzer das Plugin (UI-Sicht des zentralen Locks)? */
  ownedByMe: boolean;
  /** Nach erfolgreichem Import (z. B. Terminal neu einlesen lassen). */
  onImported?: () => void;
  className?: string;
}

export const PluginPresetFileControls = ({ pluginId, name, ownedByMe, onImported, className = 'am-tool' }: PluginPresetFileControlsProps) => {
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const onExport = useCallback(async () => {
    const file = exportPluginPreset(pluginId, name);
    if (!file) {
      setNotice('Noch kein Stand zum Exportieren.');
      return;
    }
    setBusy(true);
    try {
      const r = await saveTextToUserFile(file.text, file.fileName, PRESET_FILE_TYPE);
      setNotice(r === 'cancelled' ? 'Export abgebrochen.' : `Preset exportiert: ${file.fileName}`);
    } catch (e) {
      setNotice(`Export fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [pluginId, name]);

  const onImport = useCallback(async () => {
    // Fremder Lock: gar nicht erst eine Datei wählen lassen.
    if (!ownedByMe || !isPluginSettingsHolder(pluginId)) {
      setNotice('Import nur für den Halter des Plugins.');
      return;
    }
    setBusy(true);
    try {
      const picked = await pickUserTextFile(PRESET_FILE_TYPE);
      if (!picked) {
        setNotice('Import abgebrochen.');
        return;
      }
      const r = importPluginPreset(pluginId, picked.text);
      if (!r.ok) {
        setNotice(`Import abgelehnt: ${r.message}`);
        return;
      }
      setNotice(`Preset geladen: ${picked.name}`);
      onImported?.();
    } catch (e) {
      setNotice(`Import fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [ownedByMe, pluginId, onImported]);

  if (!ownedByMe) return null;
  const label = name ?? pluginId;
  return (
    <span className="am-preset-file" role="group" aria-label={`${label} Preset-Datei`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
      <button type="button" className={className} disabled={busy} onClick={() => { void onExport(); }}
        aria-label={`${label} Preset als Datei exportieren`} title="Preset als Datei exportieren (Speicherort wählst du)">⤓</button>
      <button type="button" className={className} disabled={busy} onClick={() => { void onImport(); }}
        aria-label={`${label} Preset aus Datei importieren`} title="Preset aus Datei importieren (nur Halter)">⤒</button>
      {notice && <span role="status" className="am-hint" style={{ fontSize: 10 }}>{notice}</span>}
    </span>
  );
};

