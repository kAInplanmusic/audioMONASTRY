import React from 'react';
import { LFO_NAMES, MOD_SOURCES, MOD_TARGETS, PATCH_PARAMS, visiblePatchKeys, type PatchNumberKey, type SyntiPatch } from '../../core/instrument/synti/patch';
import { AmCard, AmKnob } from '../am/amUi';
import { NamedSelect, ParamKnob } from './SyntiControls';

const FX_MAIN: readonly PatchNumberKey[] = ['drive', 'chorus', 'delay', 'reverb'];
const FX_MORE: readonly PatchNumberKey[] = ['delayTime', 'delayFb', 'reverbSize'];

/** Effekte, LFOs und Modulationsmatrix des Synths. */
export function SyntiModFx({ patch, onPatch }: { patch: SyntiPatch; onPatch: (change: Partial<SyntiPatch>) => void }) {
  const visible = new Set<string>(visiblePatchKeys(patch));
  const knob = (k: PatchNumberKey, size: 's' | 'xs' = 'xs') => visible.has(k)
    && <ParamKnob key={k} size={size} p={PATCH_PARAMS[k]} value={patch[k]} onChange={(key, v) => onPatch({ [key]: v })} />;
  const route = (i: number, change: Partial<SyntiPatch['routes'][number]>) => onPatch({ routes: patch.routes.map((r, k) => (k === i ? { ...r, ...change } : r)) });
  // Belegte Wege und ein freier.
  const shown = Math.min(patch.routes.length, patch.routes.reduce((last, r, i) => (r.source > 0 ? i + 1 : last), 0) + 1);
  return (
    <AmCard title="Effekte · Modulation" style={{ width: 268 }}>
      <div className="am-knobs">{FX_MAIN.map((k) => knob(k, 's'))}</div>
      {FX_MORE.some((k) => visible.has(k)) && <div className="am-c-row">{FX_MORE.map((k) => knob(k))}</div>}
      <details className="am-a-more">
        <summary>LFOs und Matrix · {patch.routes.filter((r) => r.source > 0 && r.depth !== 0).length} aktiv</summary>
        {patch.routes.slice(0, shown).map((r, i) => (
          <div key={i} className="am-c-row" role="group" aria-label={`Modulation ${i + 1}`}>
            <NamedSelect label={`Quelle ${i + 1}`} names={MOD_SOURCES} value={r.source} onChange={(source) => route(i, { source, ...(r.source === 0 && r.depth === 0 ? { depth: 0.2 } : {}) })} />
            {r.source > 0 && (
              <>
                <NamedSelect label={`Ziel ${i + 1}`} names={MOD_TARGETS} value={r.target} onChange={(target) => route(i, { target })} />
                <AmKnob size="xs" value={r.depth} min={-1} max={1} def={0} display={`${Math.round(r.depth * 100)}%`} title={`Stärke ${i + 1}`}
                  onChange={(v) => route(i, { depth: Math.round(v * 1000) / 1000 })} />
              </>
            )}
          </div>
        ))}
        {visible.has('lfo1Rate') && <div className="am-c-row"><span className="am-lbl">LFO 1</span><NamedSelect label="LFO 1 Form" names={LFO_NAMES} value={patch.lfo1Shape} onChange={(lfo1Shape) => onPatch({ lfo1Shape })} />{knob('lfo1Rate')}</div>}
        {visible.has('lfo2Rate') && <div className="am-c-row"><span className="am-lbl">LFO 2</span><NamedSelect label="LFO 2 Form" names={LFO_NAMES} value={patch.lfo2Shape} onChange={(lfo2Shape) => onPatch({ lfo2Shape })} />{knob('lfo2Rate')}</div>}
        {visible.has('modA') && <div className="am-c-row"><span className="am-lbl">Mod-Hülle</span>{knob('modA')}{knob('modD')}</div>}
      </details>
    </AmCard>
  );
}
