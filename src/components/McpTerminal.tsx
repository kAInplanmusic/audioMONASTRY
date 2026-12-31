import React, { useCallback, useEffect, useRef, useState } from 'react';
import { usePluginState } from '../hooks/usePluginState';
import { useSyntiSection, useSyntiStep } from '../hooks/useSyntiSection';
import { useSamples } from '../context/SampleContext';
import { MPC_BANKS, type MpcBank } from '../core/instrument/synti/settings';
import { PAD_COLORS } from '../core/sampler/samplerPads';
import type { AudioSample } from '../data/samples';
import { applyMpcPreset, mpcSelection, playMpcPad, selectMpcPad } from '../utils/syntiSession';
import { webRTCManager } from '../utils/WebRTCManager';
import { AmCard, AmKnob, AmSeg, AmToggle } from './am/amUi';
import { BvToggle } from './BigViewParts';
import { SyntiBigView, type SyntiBigSection } from './SyntiBigView';

/**
 * MPC des syntisamplerMONK: 16 Pads mit eigenem Klang (leere Pads spielen den
 * Synth), 4 Musterbänke, 16/32 Schritte, eigener Swing. Die Muster aller Pads
 * der gewählten Bank laufen gleichzeitig.
 */
export const McpTerminal = React.memo(function McpTerminal({ big }: { big?: SyntiBigSection }) {
  const { lockStatus } = usePluginState('syntisampler', 'PRO');
  const lockedByOther = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const { pendingSample, setPendingSample, takeoverRequest, clearTakeoverRequest } = useSamples();
  const [mpc, change] = useSyntiSection('mpc');
  const { bank, seqCount, swing, patterns, padSamples } = mpc;
  const [selPad, setSelPad] = useState(mpcSelection);
  const [noteRepeat, setNoteRepeat] = useState(false);
  const [flashPad, setFlashPad] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const repeatTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const step = useSyntiStep(seqCount);

  const select = useCallback((pad: number) => { selectMpcPad(pad); setSelPad(pad); }, []);

  const loadPad = (i: number, sample: AudioSample) => {
    if (!sample.url) { setNotice(`„${sample.name}“ hat keinen Klang zum Abspielen.`); return; }
    const { url, name, id } = sample;
    change((s) => ({ ...s, padSamples: { ...s.padSamples, [i]: { url, name, id } } }));
    setNotice(null);
    select(i);
  };

  // „In MPC übernehmen“: Klang auf das gewählte Pad.
  useEffect(() => {
    if (takeoverRequest?.pluginId !== 'mcp') return;
    loadPad(selPad, takeoverRequest.sample);
    clearTakeoverRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nur auf eine neue Übernahme reagieren
  }, [takeoverRequest]);

  const trigger = (idx: number, velocity: number) => {
    playMpcPad(idx, velocity);
    setFlashPad(idx);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlashPad(null), 160);
  };
  const stopRepeat = () => {
    if (repeatTimer.current) clearInterval(repeatTimer.current);
    repeatTimer.current = null;
  };
  const press = (idx: number, velocity: number) => {
    select(idx);
    trigger(idx, velocity);
    stopRepeat();
    if (noteRepeat) repeatTimer.current = setInterval(() => trigger(idx, velocity), 120);
  };
  useEffect(() => () => { stopRepeat(); if (flashTimer.current) clearTimeout(flashTimer.current); }, []);

  const toggleStep = (at: number) => change((s) => {
    const key = `${s.bank}:${selPad}`, old = s.patterns[key] ?? [];
    return { ...s, patterns: { ...s.patterns, [key]: Array.from({ length: Math.max(s.seqCount, old.length) }, (_, k) => (k === at ? !old[k] : !!old[k])) } };
  });

  const selPattern = (patterns[`${bank}:${selPad}`] ?? []).slice(0, seqCount);
  const selColor = PAD_COLORS[selPad];

  /** Ein Pad spielen, in beiden Ansichten gleich: Anschlag nach Höhe, Halten wiederholt. */
  const padEvents = (i: number) => ({
    onPointerDown: (e: React.PointerEvent) => {
      if (pendingSample) return;
      const r = e.currentTarget.getBoundingClientRect();
      press(i, r.height > 0 ? Math.max(0.2, Math.min(1, 1 - (e.clientY - r.top) / r.height)) : 0.9);
    },
    onPointerUp: stopRepeat,
    onPointerLeave: stopRepeat,
    onClick: (e: React.MouseEvent) => {
      if (pendingSample) { loadPad(i, pendingSample); setPendingSample(null); return; }
      if (e.detail === 0) { select(i); trigger(i, 0.9); }
    },
  });
  const setSwing = (v: number) => change((s) => ({ ...s, swing: Math.round(v * 100) / 100 }));

  return (
    <div className={`am-rackrow ${lockedByOther ? 'am-c-locked' : ''}`}>
      {big && (
        <SyntiBigView {...big} status={notice ?? `Pad ${selPad + 1}`}
          surface={(
            <div className="bv-pads" role="group" aria-label="Pads" style={{ ['--n' as string]: 8 }}>
              {PAD_COLORS.map((color, i) => (
                <button key={i} type="button" className={flashPad === i ? 'bv-hit' : ''} style={{ ['--pc' as string]: color }} aria-pressed={selPad === i} disabled={big.disabled}
                  aria-label={`Pad ${i + 1}${padSamples[i] ? `, ${padSamples[i].name}` : ''}`} {...padEvents(i)}>{padSamples[i]?.name ?? i + 1}</button>
              ))}
            </div>
          )}
          row={MPC_BANKS.map((b) => <BvToggle key={b} on={bank === b} label={b} title={`Muster-Bank ${b}`} disabled={big.disabled} onClick={() => change((s) => ({ ...s, bank: b }))} />)}
          side={<>
            <AmKnob size="l" value={swing} min={0} max={1} def={0} unit="pct" label="Swing" title="Swing der MPC-Pads" disabled={big.disabled} onChange={setSwing} />
            <BvToggle on={noteRepeat} label="Repeat" title="Pad beim Halten wiederholen" disabled={big.disabled} onClick={() => setNoteRepeat(!noteRepeat)} />
            <button type="button" disabled={big.disabled} title="Schlag auf jede Viertel" onClick={() => applyMpcPreset('four')}>Four</button>
            <button type="button" disabled={big.disabled} title="Zufälliges Muster" onClick={() => applyMpcPreset('random')}>Random</button>
          </>}
          steps={Array.from({ length: seqCount }, (_, i) => ({ on: selPattern[i] ?? false }))} stepsLabel={`Steps Pad ${selPad + 1}`} onStep={toggleStep} stepNow={step} color={selColor} />
      )}
      <AmCard title={`Pads · Bank ${bank}`} style={{ width: 236 }}
        right={<AmToggle on={noteRepeat} kind="m" disabled={lockedByOther} onClick={() => setNoteRepeat(!noteRepeat)} title="Pad beim Halten wiederholen">REPEAT</AmToggle>}>
        <div className="am-c-pads">
          {PAD_COLORS.map((color, i) => {
            const sample = padSamples[i];
            return (
              <button type="button" key={i} disabled={lockedByOther}
                aria-label={`Pad ${i + 1}${sample ? `: ${sample.name}` : ''}`} aria-pressed={selPad === i}
                title={sample ? sample.name : `Pad ${i + 1} (leer): spielt den Synth – Klang hierher ziehen`}
                {...padEvents(i)}
                onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
                onDrop={(e) => {
                  e.preventDefault();
                  try { loadPad(i, JSON.parse(e.dataTransfer.getData('application/json')) as AudioSample); } catch { setNotice('Das ist kein Klang aus der Bibliothek.'); }
                }}
                className={`am-pad ${sample ? '' : 'am-c-empty'} ${selPad === i ? 'am-c-sel' : ''} ${flashPad === i ? 'am-hit' : ''}`}
                style={{ ['--pc' as string]: color }}>
                <span>{sample ? sample.name.slice(0, 8) : String(i + 1).padStart(2, '0')}</span>
              </button>
            );
          })}
        </div>
        {notice && <small className="am-hint" role="status">{notice}</small>}
      </AmCard>

      <AmCard title={`Step-Sequenzer · Pad ${selPad + 1}`} style={{ flex: 1, minWidth: 440 }}
        right={<span className="am-c-stat"><span data-live-value="step">{step < 0 ? 'STEHT' : `STEP ${step + 1}/${seqCount}`}</span> · {selPattern.filter(Boolean).length} aktiv</span>}>
        <div className="am-c-row">
          <AmSeg<MpcBank> label="Bank" value={bank} onChange={(b) => change((s) => ({ ...s, bank: b }))} disabled={lockedByOther} options={MPC_BANKS.map((b) => [b, b] as const)} />
          <AmSeg label="Steps" value={String(seqCount) as '16' | '32'} disabled={lockedByOther}
            onChange={(v) => change((s) => ({ ...s, seqCount: v === '32' ? 32 : 16 }))} options={[['16', '16'], ['32', '32']]} />
          {(['four', 'break', 'random'] as const).map((p) => (
            <button type="button" key={p} className="am-tg" onClick={() => applyMpcPreset(p)} disabled={lockedByOther}>{p.toUpperCase()}</button>
          ))}
          {padSamples[selPad] && (
            <button type="button" className="am-tg am-m" disabled={lockedByOther} title="Klang vom Pad nehmen"
              onClick={() => change((s) => { const { [selPad]: _gone, ...rest } = s.padSamples; return { ...s, padSamples: rest }; })}>LEEREN</button>
          )}
        </div>
        <div className="am-c-seq am-c-st" style={{ ['--n' as string]: 16 }} role="group" aria-label={`Steps Pad ${selPad + 1}`}>
          {Array.from({ length: seqCount }, (_, i) => {
            const on = selPattern[i] ?? false;
            return (
              <React.Fragment key={i}>
                {i % 16 === 0 && <span className="am-c-trk am-on" style={{ ['--c' as string]: selColor }}>PAD {selPad + 1}{seqCount === 32 ? (i === 0 ? ' ·1' : ' ·2') : ''}</span>}
                <button type="button" aria-label={`Step ${i + 1}`} aria-pressed={on} onClick={() => toggleStep(i)} disabled={lockedByOther}
                  className={`am-stp ${on ? 'am-v2' : ''} ${i % 4 === 0 ? 'am-q' : ''} ${step === i ? 'am-ph' : ''}`}
                  style={{ ['--c' as string]: selColor }}>
                  {i + 1}
                </button>
              </React.Fragment>
            );
          })}
        </div>
      </AmCard>

      <AmCard title="Groove" style={{ width: 120 }}>
        <div className="am-knobs">
          <AmKnob value={swing} min={0} max={1} def={0} unit="pct" label="Swing" title="Swing der MPC-Pads" disabled={lockedByOther}
            onChange={setSwing} />
        </div>
      </AmCard>
    </div>
  );
});
