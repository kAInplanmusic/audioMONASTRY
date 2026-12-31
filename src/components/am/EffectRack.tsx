/**
 * effectMONK · Send-Effekt
 * ========================
 * Die vier Regler sind die Parameter des einen Send-Effekts, den der Backend-Main
 * rechnet und der Monitor nachbildet (`EFFECT_SEND_PARAMS`): geschrieben wird nur
 * der Session-Abschnitt `effect.backendMain`, beide Pfade lesen ihn von dort
 * (`mainProcessorSnapshot`, `useMonitorSendEffect`). Kein eigener Engine-Aufruf:
 * der frühere Weg über `setEffectParams`/`setOptionalReverb` ist seit TODO 2.1/3.5
 * im V2-Pfad ohne Wirkung.
 */
import React, { useState } from 'react';
import { EFFECT_SEND_PARAMS } from '../../core/audio/nodes/fxSendReturnNode';
import { readPluginSettings, writePluginSettings } from '../../utils/pluginSettings';
import { useLivePluginSettings } from '../../hooks/useLivePluginSettings';
import { AmCard, AmKnob, AmLed } from './amUi';
import { EffectBigView } from '../EffectBigView';
import { useBigView } from '../../hooks/useBigView';
import { usePluginState } from '../../hooks/usePluginState';
import { webRTCManager } from '../../utils/WebRTCManager';

type FxParams = Record<'wet' | 'feedback' | 'rate' | 'depth', number>;

/** Charaktere = benannte Parameter-Sätze des EINEN realen Effekts. */
const CHARACTERS: readonly { id: string; name: string; hint: string; fx: FxParams }[] = [
  { id: 'slap', name: 'Slap', hint: 'kurz, trocken', fx: { wet: 0.22, feedback: 0.18, rate: 0.62, depth: 0.10 } },
  { id: 'delay', name: 'Delay', hint: 'klarer Nachhall', fx: { wet: 0.35, feedback: 0.62, rate: 0.34, depth: 0.15 } },
  { id: 'chorus', name: 'Chorus', hint: 'breit, schwebend', fx: { wet: 0.42, feedback: 0.22, rate: 0.22, depth: 0.78 } },
  { id: 'phaser', name: 'Phaser', hint: 'wellig, rhythmisch', fx: { wet: 0.38, feedback: 0.48, rate: 0.16, depth: 0.62 } },
  { id: 'wash', name: 'Wash', hint: 'lang, diffus', fx: { wet: 0.55, feedback: 0.80, rate: 0.08, depth: 0.45 } },
];

const KNOBS = [
  ['wet', 'Wet', 'Anteil des Effekts im Send', 'pct'],
  ['feedback', 'Feedback', 'Rückkopplung (0–0,9)', 'pct'],
  ['rate', 'Rate', 'Modulationsrate (0,05–10 Hz)', 'raw'],
  ['depth', 'Depth', 'Modulationstiefe', 'pct'],
] as const;

/** Name → Vorgabe und Grenzen; dieselbe Tabelle wie Backend-Main und Monitor. */
const RANGE = Object.fromEntries(EFFECT_SEND_PARAMS.map(([name, def, min, max]) => [name, { def, min, max }])) as Record<string, { def: number; min: number; max: number }>;

type Saved = Record<string, unknown>;
const readSaved = (): Saved => readPluginSettings<Saved>('effect', { section: 'backendMain' }) ?? {};

function toFx(saved: Saved): FxParams {
  const value = (name: string) => {
    const v = saved[name], r = RANGE[name];
    return typeof v === 'number' && Number.isFinite(v) ? Math.max(r.min, Math.min(r.max, v)) : r.def;
  };
  return { wet: value('wet'), feedback: value('feedback'), rate: value('rate'), depth: value('depth') };
}

export const EffectRack = React.memo(function EffectRack({ fxLock = false }: { fxLock?: boolean }) {
  const [fx, setFx] = useState<FxParams>(() => toFx(readSaved()));

  // Externer Session-Stand (Undo/Redo, KI-Delegation, Automation).
  useLivePluginSettings<Saved>('effect', (next) => setFx(toFx(next)), { section: 'backendMain' });

  const patch = (change: Partial<FxParams>) => {
    if (fxLock) return;
    const saved = readSaved();
    const next = { ...toFx(saved), ...change };
    setFx(next);
    writePluginSettings('effect', { ...saved, ...next }, { section: 'backendMain' });
  };

  const isOn = (character: FxParams) => KNOBS.every(([key]) => Math.abs(fx[key] - character[key]) < 0.005);
  const { lockStatus } = usePluginState('effect', 'PRO');
  const lockedByOther = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const bigOpen = useBigView().current === 'effect';

  return (
    <div className="am-rackrow" data-testid="effect-rack">
      {bigOpen && (
        <EffectBigView fx={fx} range={RANGE} onChange={patch} disabled={fxLock || lockedByOther}
          characters={CHARACTERS.map((c) => ({ id: c.id, name: c.name, hint: c.hint, on: isOn(c.fx), pick: () => patch(c.fx) }))} />
      )}
      <AmCard title="Send-Effekt · Main + PA" style={{ flex: 1, minWidth: 'min(460px, 100%)' }}
        right={fxLock ? <AmLed on color="lock" size="s" label="FX-Lock aktiv" /> : undefined}>
        <div className="am-fxrow">
          <div className="am-fxchars" role="group" aria-label="Effekt-Charakter">
            {CHARACTERS.map((c) => {
              const on = isOn(c.fx);
              return (
                <button key={c.id} type="button" className={`am-fxbox ${on ? 'am-on' : ''}`} onClick={() => patch(c.fx)}
                  disabled={fxLock} aria-pressed={on} aria-label={`Effekt-Charakter ${c.name}`}>
                  <b>{c.name}</b>
                  <small>{c.hint}</small>
                </button>
              );
            })}
          </div>
          <div className="am-knobs">
            {KNOBS.map(([key, label, title, unit]) => (
              <AmKnob key={key} value={fx[key]} min={RANGE[key].min} max={RANGE[key].max} def={RANGE[key].def} log={key === 'rate'}
                unit={unit} label={label} title={title} onChange={(v) => patch({ [key]: v })} disabled={fxLock} />
            ))}
          </div>
        </div>
        <span className="am-hint">Zu hören, sobald der DJ im Pult den Send des Kanals und Macro 2 aufdreht.</span>
      </AmCard>
    </div>
  );
});
