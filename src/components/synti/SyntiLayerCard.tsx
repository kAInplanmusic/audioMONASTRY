import React from 'react';
import {
  FILTER_NAMES, LAYER_PARAMS, LAYER_SOURCES, SHAPE_NAMES, SOURCE_LABEL, visibleLayerKeys,
  type LayerNumberKey, type LayerSource, type SyntiLayer, type SyntiPatch,
} from '../../core/instrument/synti/patch';
import type { SyntiFmBank } from '../../core/instrument/synti/settings';
import { WAVE_NAMES } from '../../core/instrument/synti/tables';
import type { Dx7Patch } from '../../core/instrument/fmEngine';
import { AmCard, AmSeg, AmToggle } from '../am/amUi';
import { SyntiFmEditor } from './SyntiFmEditor';
import { NamedSelect, ParamKnob, SoundPicker } from './SyntiControls';

/** Hauptregler der Schicht; alles andere liegt eingeklappt darunter. */
const MAIN: readonly LayerNumberKey[] = ['level', 'pan', 'octave', 'pw', 'morph', 'unison', 'detune', 'fmIndex', 'gPos', 'gSize', 'gDensity', 'gSpray', 'gPitch', 'cutoff', 'reso', 'envAmt'];
const TUNING: readonly LayerNumberKey[] = ['semi', 'fine', 'spread', 'sub', 'noise', 'key', 'vel'];
const AMP: readonly LayerNumberKey[] = ['aA', 'aD', 'aS', 'aR'];
const FILTER_ENV: readonly LayerNumberKey[] = ['fA', 'fD', 'fS', 'fR'];

export function SyntiLayerCard({ patch, index, bank, onSelect, onLayer, onAdd, onRemove, onBank }: {
  patch: SyntiPatch; index: number; bank: SyntiFmBank | null;
  onSelect: (i: number) => void; onLayer: (i: number, change: Partial<SyntiLayer>) => void;
  onAdd: () => void; onRemove: (i: number) => void; onBank: (bank: SyntiFmBank, first: Dx7Patch) => void;
}) {
  const layer = patch.layers[index];
  const visible = new Set<string>(visibleLayerKeys(layer, patch.routes));
  const set = (change: Partial<SyntiLayer>) => onLayer(index, change);
  const knobs = (keys: readonly LayerNumberKey[], size: 's' | 'xs' = 's') => keys.filter((k) => visible.has(k)).map((k) => (
    <ParamKnob key={k} size={size} p={LAYER_PARAMS[k]} value={layer[k]} onChange={(key, v) => set({ [key]: v })} />
  ));
  const filterEnv = knobs(FILTER_ENV, 'xs');
  return (
    <AmCard title={`Schicht ${index + 1}`} style={{ flex: 1, minWidth: 380 }}
      right={(
        <span className="am-c-row">
          <span className="am-seg" role="group" aria-label="Schicht wählen">
            {patch.layers.map((l, i) => (
              <button key={i} type="button" className={i === index ? 'am-on' : ''} aria-pressed={i === index} onClick={() => onSelect(i)}
                title={`Schicht ${i + 1}: ${SOURCE_LABEL[l.source]}${l.on ? '' : ' (aus)'}`} style={l.on ? undefined : { opacity: 0.5 }}>
                {i + 1}
              </button>
            ))}
          </span>
          {patch.layers.length < 4 && <button type="button" className="am-tg" onClick={onAdd} title="Schicht hinzufügen">＋</button>}
          {patch.layers.length > 1 && <button type="button" className="am-tg am-m" onClick={() => onRemove(index)} title={`Schicht ${index + 1} entfernen`}>−</button>}
          <AmToggle on={layer.on} title={`Schicht ${index + 1} hörbar`} onClick={() => set({ on: !layer.on })}>{layer.on ? 'AN' : 'AUS'}</AmToggle>
        </span>
      )}>
      <div className="am-c-row">
        <AmSeg<LayerSource> label="Klangquelle" value={layer.source} onChange={(source) => set({ source })}
          options={LAYER_SOURCES.map((s) => [s, SOURCE_LABEL[s]] as const)} />
        {layer.source === 'va' && <NamedSelect label="Wellenform" names={SHAPE_NAMES} value={layer.shape} onChange={(shape) => set({ shape })} />}
        {layer.source === 'wave' && <NamedSelect label="Wellentabelle" names={WAVE_NAMES} value={layer.wave} onChange={(wave) => set({ wave })} />}
        {visible.has('sample') && <SoundPicker label="Klang der Schicht" value={layer.sample} textures onPick={({ url, name }) => set({ sample: { url, name } })} />}
        {visible.has('freeze') && <AmToggle on={layer.freeze} title="Einfrieren: Körner bleiben an der Position stehen" onClick={() => set({ freeze: !layer.freeze })}>EINFRIEREN</AmToggle>}
        {visible.has('loop') && <AmToggle on={layer.loop} title="Klang endlos wiederholen" onClick={() => set({ loop: !layer.loop })}>LOOP</AmToggle>}
        <NamedSelect label="Filterart" names={FILTER_NAMES} value={layer.filter} onChange={(filter) => set({ filter })} />
      </div>
      {layer.source === 'fm' && <SyntiFmEditor layer={layer} bank={bank} onLayer={set} onBank={onBank} />}
      <div className="am-knobs" style={{ justifyContent: 'flex-start' }}>{knobs(MAIN)}</div>
      <details className="am-a-more">
        <summary>Hüllkurven und Feinheiten</summary>
        <div className="am-c-row">{knobs(TUNING, 'xs')}</div>
        {visible.has('aA') && <div className="am-c-row" role="group" aria-label="Lautstärkehülle"><span className="am-lbl">Lautstärke</span>{knobs(AMP, 'xs')}</div>}
        {filterEnv.length > 0 && <div className="am-c-row" role="group" aria-label="Filterhülle"><span className="am-lbl">Filter</span>{filterEnv}</div>}
      </details>
    </AmCard>
  );
}
