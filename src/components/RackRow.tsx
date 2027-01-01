import { storageGetJson, storageSetJson } from '../utils/storage';
import React, { useCallback, useState } from 'react';
import { AM_MODULE, AM_PATH, AmMark, AmSvg, amColor } from './am/amUi';
import { onMainLevel, readMainLevel } from '../core/audio/mainLevel';
import { LiveMeter } from './am/live';
import { setPluginTransport } from '../core/session/pluginTransport';
import { latestAudio } from '../utils/djHandoffClient';
import { audioEngine } from '../utils/audioEngine';
import { getPluginThemeClass } from '../utils/pluginTheme';
import { PLUGIN_MODE_LABELS, type PluginMode } from '../core/session/pluginMode';
import { PluginPresetFileControls } from './terminalShared';
import { MONK_DRAG_MIME, MONK_SCRATCH_MIME, readMonkDragItem, type ScratchpadDragItem } from '../core/session/sessionScratchpad';
import { UndoRedoControls } from './UndoRedoControls';
import { beginPluginGesture, endPluginGesture } from '../utils/pluginSettings';
import { usePluginPlaying } from '../hooks/usePluginPlaying';
import { useBigView } from '../../hooks/useBigView';
import { BigViewOpenButton } from './BigView';
import { CaptureAutomationControls } from './CaptureAutomationControls';
import { hasAiMode } from '../core/session/pluginDelegation';

const VIEW_KEY = 'audiomonastry_view';
function readFolded(): string[] {
  const folded = storageGetJson<{ folded?: unknown }>(VIEW_KEY)?.folded;
  return Array.isArray(folded) ? folded.filter((x): x is string => typeof x === 'string') : [];
}

interface RackRowProps {
  id: string;
  name: string;
  short: string;
  /** Nummer in Kopfreihenfolge, zweistellig ("01"–"16"). */
  number?: string;
  icon: React.ComponentType<{ size?: number | string; className?: string; style?: React.CSSProperties }>;
  /** Sichtbarer Modus (UI2-P0-002): Aus / An / KI; Lock ist unabhängig. */
  mode: PluginMode;
  onModeChange?: (mode: PluginMode) => void;
  /** Anzeigename des Halters (null = frei). */
  ownerLabel: string | null;
  /** KI läuft ohne Halter: Anzeigename dessen, der sie freigegeben hat. */
  delegateLabel?: string | null;
  delegateColor?: string;
  /** Farbe des Halters (Nutzer 1–4). */
  ownerColor?: string;
  ownedByMe: boolean;
  lockedByOther: boolean;
  /** Bedienfläche sichtbar (nur Halter bei ON; mixerMONK: nur Halter). */
  panelOpen: boolean;
  /** Zeile für alle, die die Bedienfläche nicht sehen. */
  summary?: string;
  /** Modul klingt gerade (Button leuchtet). */
  running?: boolean;
  /** Gesetzt = Aus/An/KI gesperrt (Tooltip-Text, z. B. mixerMONK, fremdes Plugin). */
  cycleLockedReason?: string;
  /** SYNC gegen Main (UI2-P0-003), nur für spielende Plugins. */
  sync?: { on: boolean; onToggle: () => void; disabled?: boolean };
  /** Zusätzliche Kopfzeilen-Elemente (z. B. Mixer-Übergabe). */
  headerExtra?: React.ReactNode;
  /** P1-4: "In Zwischenablage senden" – kopiert Plugin-State/Config als JSON. */
  onCopy?: () => void;
  /** P1-4: Scratchpad-Eintrag auf dieses Modul ziehen → laden/anwenden. */
  onLoadScratch?: (entry: ScratchpadDragItem) => void;
  /** Bedienfläche auch eingeklappt gemountet halten (versteckt), damit ihr
   *  gespiegelter Zustand bei einer Übergabe erhalten bleibt (mixerMONK). */
  keepMounted?: boolean;
  /** ▶/■ im Streifen: nur für klingende Plugins (Session, pluginTransport.ts). */
  playable?: boolean;
  children?: React.ReactNode;
}

/** Mini-Pegel im Streifen: Main-Pegel, solange das Plugin an ist und spielt. */
const StripMeter = React.memo(function StripMeter({ active }: { active: boolean }) {
  const level = () => (active && audioEngine.getIsPlaying() ? readMainLevel().level : 0), listen = active ? onMainLevel : null;
  return (
    <div className="am-smeter" title="Pegel (Main, solange aktiv)" aria-hidden="true">
      <LiveMeter level={level} listen={listen} />
      <LiveMeter level={() => level() * 0.94} listen={listen} />
    </div>
  );
});

const MODES: readonly PluginMode[] = ['OFF', 'ON', 'AI'];

/**
 * RackRow – ein Plugin-Streifen nach docs/UI_SPEC.md und dem Entwurf
 * docs/design/audioMONASTRY-design.html: Nummer, Name in Modulfarbe,
 * Aus/An/KI, Halter, SYNC, ▶/■. Werkzeuge (Zwischenablage, Undo, Automation,
 * Preset-Datei) stehen nur im aufgeklappten Fenster. Fremde Plugins sind
 * eingeklappt und gesperrt; nur der mixerMONK-Halter darf eine Übernahme anfragen.
 */
export const RackRow = React.memo(function RackRow({
  id,
  name,
  short,
  number,
  icon: _icon,
  mode,
  ownerLabel,
  ownerColor,
  delegateLabel = null,
  delegateColor,
  ownedByMe,
  lockedByOther,
  panelOpen,
  summary,
  running = false,
  onModeChange,
  cycleLockedReason,
  sync,
  headerExtra,
  onCopy,
  onLoadScratch,
  keepMounted = false,
  playable = false,
  children,
}: RackRowProps) {
  // Aufklapp-Pfeil: nur die eigene Ansicht (andere sehen fremde Plugins ohnehin eingeklappt).
  // Persönliche Einstellung: bleibt je Anmeldename im Browser.
  const [expanded, setExpanded] = useState(() => !readFolded().includes(id));
  const toggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    const others = readFolded().filter((x) => x !== id);
    storageSetJson(VIEW_KEY, { folded: next ? others : [...others, id] });
  };
  // Großansicht eines zugeklappten Plugins: aufklappen, sonst ist dessen Bedienfläche nicht da (und bliebe beim Schließen stumm).
  if (useBigView().current === id && !expanded) setExpanded(true);
  // STORE-P1-001: nach einem Preset-Import die Bedienfläche neu einhängen, damit
  // sie den importierten Session-Stand (readPluginSettings) als Einstieg liest.
  const [presetRev, setPresetRev] = useState(0);
  const onPresetImported = useCallback(() => setPresetRev((r) => r + 1), []);
  // H4: jede Zieh-/Klickgeste im Plugin-Fenster wird genau ein Undo-Schritt.
  const onGestureStart = useCallback(() => {
    if (!ownedByMe || lockedByOther) return;
    beginPluginGesture(id);
    const end = (): void => {
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      endPluginGesture(id);
    };
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
  }, [id, ownedByMe, lockedByOther]);
  const showPanel = panelOpen && expanded;
  const playing = usePluginPlaying(id, playable);
  const active = mode !== 'OFF';
  // Ein ausgeschaltetes Plugin klingt nicht, auch wenn sein ▶-Stand gemerkt bleibt.
  const sounding = playing && active;

  const color = amColor(id);
  const sub = AM_MODULE[id];
  const locked = lockedByOther || !!cycleLockedReason;

  return (
    <section
      id={`rack-${id}`}
      data-plugin-mode={mode}
      data-plugin-owner={ownedByMe ? 'me' : ownerLabel ? 'other' : 'none'}
      className={`am-box am-st ${showPanel ? 'am-open' : ''} ${getPluginThemeClass(id)}`}
      style={{ ['--c' as string]: color, ['--u' as string]: (delegateLabel ? delegateColor : ownerColor) ?? '#ffffff', ...(active ? { borderColor: `color-mix(in srgb, ${color} 55%, var(--ln2))` } : {}) }}
      aria-label={name}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(MONK_SCRATCH_MIME)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={(e) => {
        const entry = readMonkDragItem(e, MONK_SCRATCH_MIME);
        if (entry && onLoadScratch && ownedByMe) {
          e.preventDefault();
          onLoadScratch(entry);
        }
      }}
    >
      <div className="am-sh" title={!showPanel && summary ? summary : undefined}>
        <span
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(MONK_DRAG_MIME, JSON.stringify({ type: 'module', id, name, state: mode } satisfies ScratchpadDragItem));
            e.dataTransfer.effectAllowed = 'copy';
          }}
          role="img" aria-label={`${name} in den Zwischenspeicher ziehen`}
          title={`${short}: in den Zwischenspeicher ziehen`}
          style={{ cursor: 'grab', display: 'inline-flex' }}
        >
          <AmMark />
        </span>
        <div className="am-nm">
          <h2 title={sub ? `Vorbild: ${sub.vb}` : undefined}>
            {number && <i>{number}</i>}
            <em style={{ color: 'var(--c)' }}>{name.replace(/MONK$/, '')}</em>MONK
          </h2>
          <div className="am-chips3" role="group" aria-label={`${name} Betriebsmodus`}>
            {MODES.filter((m) => m !== 'AI' || id === 'mixer' || hasAiMode(id)).map((m) => (
              <button type="button" key={m} aria-pressed={m === mode}
                aria-label={`${name} ${m === 'AI' ? 'KI-gesteuert' : PLUGIN_MODE_LABELS[m]}`}
                disabled={locked || !onModeChange}
                title={cycleLockedReason ? `Gesperrt: ${cycleLockedReason}` : (m === 'AI' ? 'KI-gesteuert (nur Halter)' : `${PLUGIN_MODE_LABELS[m]} (nur Halter)`)}
                onClick={() => onModeChange?.(m)}
                className={m === mode ? `am-on ${m === 'AI' ? 'am-ai' : m === 'OFF' ? 'am-off' : running ? 'am-run' : ''}` : ''}>
                {PLUGIN_MODE_LABELS[m]}
              </button>
            ))}
          </div>
          <span className="am-who">
            {ownerLabel || delegateLabel ? <span className="am-udot" style={{ width: 9, height: 9 }} /> : null}
            {ownerLabel ? (ownedByMe ? 'du' : ownerLabel) : delegateLabel ? (delegateLabel === 'du' ? 'KI für dich' : `KI für ${delegateLabel}`) : 'frei'}
          </span>
          {headerExtra}
        </div>

        {sync && (
          <button
            type="button"
            onClick={sync.onToggle}
            disabled={sync.disabled}
            aria-pressed={sync.on}
            aria-label={`${name} SYNC gegen Main ${sync.on ? 'an' : 'aus'}`}
            title={sync.disabled ? 'SYNC kann nur der Halter ändern' : 'SYNC: Start auf dem nächsten Main-Takt, taktgleich mit Main, Tempo und Tonart von Main (nur Halter)'}
            className={`am-tg am-sync ${sync.on ? 'am-on' : ''}`}
          >
            ⟲ SYNC
          </button>
        )}
        {id === 'voice' || id === 'song' ? (
          <div className="am-tp" role="group" aria-label={`${name} vorhören`}>
            <button type="button" disabled={!ownedByMe} aria-label={`${name} vorhören`}
              title={ownedByMe ? 'Letzte Erzeugung vorhören – hörst nur du. Auf Main legt sie der DJ.' : 'Nur der Halter'}
              onClick={() => { const audio = latestAudio(id); if (audio) audioEngine.previewSample('channel8', undefined, audio.url); }}>▶</button>
            <button type="button" disabled={!ownedByMe} aria-label={`${name} Vorhören stoppen`} title={ownedByMe ? 'Vorhören beenden' : 'Nur der Halter'}
              onClick={() => audioEngine.stopPreview()}>■</button>
          </div>
        ) : playable && (
          <div className="am-tp" role="group" aria-label={`${name} auf Main`}>
            <button type="button" className={sounding ? 'am-on' : ''} aria-pressed={sounding} disabled={!ownedByMe}
              aria-label={`${name} auf Main spielen`}
              title={ownedByMe ? 'Auf Main spielen (nur Halter)' : 'Nur der Halter'}
              onClick={() => setPluginTransport(id, true)}>▶</button>
            <button type="button" className={!playing && active ? 'am-on am-stop' : ''} aria-pressed={!playing && active} disabled={!ownedByMe}
              aria-label={`${name} auf Main stoppen`}
              title={ownedByMe ? 'Auf Main stumm schalten (nur Halter)' : 'Nur der Halter'}
              onClick={() => setPluginTransport(id, false)}>■</button>
          </div>
        )}
        <StripMeter active={mode !== 'OFF' && (!playable || playing)} />
        <BigViewOpenButton id={id} name={name} />
        <button
          type="button"
          className={`am-fold ${showPanel ? 'am-open' : ''}`}
          onClick={toggleExpanded}
          disabled={!panelOpen}
          aria-expanded={showPanel}
          aria-label={`${name} ${showPanel ? 'zuklappen' : 'aufklappen'}`}
          title={panelOpen ? (showPanel ? 'Zuklappen' : 'Aufklappen') : 'Aufklappen kann nur der Halter, wenn An oder KI'}
        >
          <AmSvg d="M6 9l6 6 6-6" />
        </button>
      </div>

      {showPanel && ownedByMe ? (
        <div className="am-stools" role="group" aria-label={`${name} Werkzeuge`}>
          {onCopy && ownedByMe && (
            <button type="button" onClick={onCopy} aria-label={`${name} in Zwischenablage senden`} title="Stand als JSON in die Zwischenablage" className="am-tool">
              <AmSvg d={AM_PATH.clip} />
            </button>
          )}
          <UndoRedoControls pluginId={id} />
          <CaptureAutomationControls pluginId={id} name={name} ownedByMe={ownedByMe && !lockedByOther} />
          <PluginPresetFileControls pluginId={id} name={name} ownedByMe={ownedByMe && !lockedByOther} onImported={onPresetImported} />
        </div>
      ) : null}

      {children && (showPanel || keepMounted) ? (
        <div className="am-sb" hidden={!showPanel} onPointerDownCapture={onGestureStart}><React.Fragment key={presetRev}>{children}</React.Fragment></div>
      ) : null}
    </section>
  );
});
