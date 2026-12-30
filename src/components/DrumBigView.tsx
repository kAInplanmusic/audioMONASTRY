/** drumsamplerMONK groß: Pads und Steps in Fingergröße. Alles schreibt in den Stand des DrumMachineTerminal. */
import React, { useState, useSyncExternalStore } from 'react';
import { DRUM_KITS, type DrumKit } from '../data/drumKits';
import type { AudioSample } from '../data/samples';
import { isPluginSynced, pluginSyncVersion, setPluginSync, subscribePluginSync } from '../core/session/pluginSync';
import { setPluginTransport } from '../core/session/pluginTransport';
import { usePluginPlaying } from '../hooks/usePluginPlaying';
import { AmKnob } from './am/amUi';
import { BigViewFrame } from './BigView';
import { UndoRedoControls } from './UndoRedoControls';

export type DrumPatternPreset = 'FOUR' | 'OFF' | 'FILL' | 'RANDOM';
const PRESETS: readonly (readonly [DrumPatternPreset, string])[] = [['FOUR', 'Four'], ['OFF', 'Off'], ['FILL', 'Fill'], ['RANDOM', 'Random']];

interface DrumBigViewProps {
  kit: DrumKit; onKit: (id: string) => void;
  selectedId: string; hitId: string | null; onPad: (s: { id: string }) => void;
  pattern: boolean[]; samples: Record<number, AudioSample>; stepCount: 16 | 32; onStepCount: (n: 16 | 32) => void;
  /** Laufender Schritt, −1 = Main steht. */
  stepNow: number; onStep: (i: number) => void;
  onPreset: (p: DrumPatternPreset) => void; onClear: () => void;
  bank: 'A' | 'B'; onBank: (b: 'A' | 'B') => void; chain: boolean; onChain: () => void;
  flam: boolean; onFlam: () => void; roll: boolean; onRoll: () => void; swing: number; onSwing: (v: number) => void;
  bpm: number; isPlaying: boolean; disabled: boolean;
  typeColors: Record<string, string>; stepColors: readonly string[];
}

const NAME = 'drumsamplerMONK';

export function DrumBigView(p: DrumBigViewProps) {
  const { disabled } = p;
  const [page, setPage] = useState(0);
  // Bei 16 Steps gibt es nur eine Seite.
  const first = p.stepCount === 32 ? page * 16 : 0;
  const playing = usePluginPlaying('drumsampler');
  useSyncExternalStore(subscribePluginSync, pluginSyncVersion, pluginSyncVersion);
  const synced = isPluginSynced('drumsampler');
  const toggle = (label: string, on: boolean, onClick: () => void, title?: string) => (
    <button key={label} type="button" aria-pressed={on} disabled={disabled} title={title} onClick={onClick}>{label}</button>
  );
  return (
    <BigViewFrame id="drumsampler" name={NAME} tools={<>
      <span className="bv-info" role="status">{p.bpm} BPM{p.isPlaying ? '' : ' · Main steht'}</span>
      <select className="am-sel" aria-label="Drum-Kit (Modell)" value={p.kit.id} disabled={disabled} onChange={(e) => p.onKit(e.target.value)}>
        {DRUM_KITS.map((k) => <option key={k.id} value={k.id}>{k.name}</option>)}
      </select>
      <button type="button" aria-pressed={synced} disabled={disabled} title="Taktgleich mit Main" onClick={() => setPluginSync('drumsampler', !synced)}>SYNC</button>
      <button type="button" className="bv-sym" aria-pressed={playing} disabled={disabled} aria-label={`${NAME} spielen`} onClick={() => setPluginTransport('drumsampler', true)}>▶</button>
      <button type="button" className="bv-sym bv-stop" aria-pressed={!playing} disabled={disabled} aria-label={`${NAME} stoppen`} onClick={() => setPluginTransport('drumsampler', false)}>■</button>
    </>}>
      <div className="bv-body">
        <div className="bv-pads" role="group" aria-label={`Sounds ${p.kit.name}`} style={{ ['--n' as string]: Math.ceil(p.kit.sounds.length / 2) }}>
          {p.kit.sounds.map((s) => (
            <button key={s.id} type="button" className={p.hitId === s.id ? 'bv-hit' : ''} style={{ ['--pc' as string]: p.typeColors[s.type] ?? '#34d399' }}
              aria-pressed={s.id === p.selectedId} disabled={disabled}
              // Beim Berühren, nicht erst beim Loslassen – und auch mit zwei Fingern zugleich.
              onPointerDown={(e) => { if (e.button === 0) p.onPad(s); }}
              onClick={(e) => { if (e.detail === 0) p.onPad(s); }}>{s.name}</button>
          ))}
        </div>
        <div className="bv-row" role="group" aria-label="Muster">
          {PRESETS.map(([id, label]) => <button key={id} type="button" disabled={disabled} onClick={() => p.onPreset(id)}>{label}</button>)}
          <button type="button" disabled={disabled} title="Spur leeren" onClick={p.onClear}>Clear</button>
          <UndoRedoControls pluginId="drumsampler" />
          <span className="bv-gap" />
          {p.stepCount === 32 && [0, 1].map((n) => (
            <button key={n} type="button" className={Math.floor(p.stepNow / 16) === n ? 'bv-here' : ''} aria-pressed={page === n} onClick={() => setPage(n)}>{n ? '17–32' : '1–16'}</button>
          ))}
          {toggle('16', p.stepCount === 16, () => { setPage(0); p.onStepCount(16); }, '16 Steps')}
          {toggle('32', p.stepCount === 32, () => p.onStepCount(32), '32 Steps')}
          {toggle('A', p.bank === 'A', () => p.onBank('A'), 'Pattern-Bank A')}
          {toggle('B', p.bank === 'B', () => p.onBank('B'), 'Pattern-Bank B')}
        </div>
        <div className="bv-steps" role="group" aria-label={`Steps ${p.kit.sounds.find((s) => s.id === p.selectedId)?.name ?? ''}`}>
          {Array.from({ length: 16 }, (_, k) => {
            const i = first + k, sample = p.samples[i];
            return (
              <button key={i} type="button" className={p.stepNow === i ? 'bv-now' : ''} style={{ ['--sc' as string]: p.stepColors[Math.floor(k / 4)] }}
                aria-pressed={p.pattern[i] ?? false} disabled={disabled} aria-label={sample ? `Step ${i + 1}, ${sample.name}` : `Step ${i + 1}`} onClick={() => p.onStep(i)}>
                {sample ? sample.name.slice(0, 8) : i + 1}
              </button>
            );
          })}
        </div>
        <div className="bv-side" role="group" aria-label="Groove">
          <AmKnob size="l" value={p.swing} min={0} max={1} def={0} unit="pct" label="Swing" title="Swing (systemweit)" disabled={disabled} onChange={p.onSwing} />
          {toggle('Flam', p.flam, p.onFlam, 'Zweiter Schlag nach 30 ms')}
          {toggle('Roll', p.roll, p.onRoll, 'Zwei Nachschläge')}
          {toggle('Chain', p.chain, p.onChain, 'A und B im Wechsel spielen')}
        </div>
      </div>
    </BigViewFrame>
  );
}
