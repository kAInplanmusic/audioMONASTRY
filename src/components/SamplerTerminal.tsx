import React, { useEffect, useState } from 'react';
import { useSyntiSection, useSyntiStep } from '../hooks/useSyntiSection';
import { useSamples } from '../context/SampleContext';
import type { AudioSample } from '../data/samples';
import { audioEngine } from '../utils/audioEngine';
import { analyzeMusic } from '../utils/audioAnalyzer';
import { captureToClip } from '../core/sampler/samplerCapture';
import { emptyPad, firstFreePad, MIN_SPAN, PAD_COLORS, spreadSlices, updateBankPad, type SamplerBank, type SamplerPad } from '../core/sampler/samplerPads';
import type { SliceMode } from '../core/sampler/slices';
import { readProjectTimeSignature } from '../core/session/projectTimeSignature';
import { playSamplerPad } from '../utils/syntiSession';
import { AmCard, AmKnob, AmSeg, AmToggle } from './am/amUi';
import { SampleWave } from './synti/SampleWave';
import { BvToggle, onTouch } from './BigViewParts';
import { SyntiBigView, type SyntiBigSection } from './SyntiBigView';
import { SoundPicker } from './synti/SyntiControls';

const SLICE_MODES: readonly (readonly [string, string, SliceMode])[] = [
  ['auto', 'Anschläge', 'auto'], ['2', '2 Teile', 2], ['4', '4 Teile', 4], ['8', '8 Teile', 8], ['16', '16 Teile', 16],
];
const signed = (n: number): string => `${n > 0 ? '+' : ''}${n}`;
const percent = (v: number): string => `${(v * 100).toFixed(1)}%`;

/**
 * Sampler: 2 Bänke mit je 16 Pads. Jedes Pad spielt einen Ausschnitt seines
 * Klangs vorwärts, rückwärts oder als Schleife; SLICE verteilt einen Klang auf
 * die folgenden Pads. Die Muster aller Pads beider Bänke laufen gleichzeitig.
 */
export const SamplerTerminal = React.memo(function SamplerTerminal({ big }: { big?: SyntiBigSection }) {
  const [sampler, change] = useSyntiSection('sampler');
  const { addSample, pendingSample, setPendingSample, takeoverRequest, clearTakeoverRequest } = useSamples();
  const [sel, setSel] = useState<number | null>(null);
  const [selStep, setSelStep] = useState(0);
  const [sliceMode, setSliceMode] = useState('auto');
  const [capturing, setCapturing] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const { bank, seqs, stepPitches, seqCount } = sampler;
  const pads = sampler.pads[bank];
  const step = useSyntiStep(seqCount);
  const seqKey = (pad: number) => `${bank}:${pad}`;

  const updatePad = (i: number, patch: Partial<SamplerPad>, inBank: SamplerBank = bank) =>
    change((s) => ({ ...s, pads: updateBankPad(s.pads, inBank, i, patch) }));

  /** Neuer Klang auf ein Pad: ganzer Klang, Einstellungen des Ausschnitts zurück. */
  const loadPad = (i: number, sound: { url?: string; name: string; id?: string }) => {
    if (!sound.url) { setNotice(`„${sound.name}“ hat keinen Klang zum Abspielen.`); return; }
    const { start, end, loopStart, loopEnd } = emptyPad(i);
    const url = sound.url, target = bank;
    updatePad(i, { url, name: sound.name, sampleId: sound.id, start, end, loopStart, loopEnd, bpm: undefined, key: undefined, seconds: undefined });
    setSel(i);
    setNotice(null);
    void analyzeMusic(url).then((a) => {
      if (a) change((s) => (s.pads[target][i].url === url ? { ...s, pads: updateBankPad(s.pads, target, i, { bpm: a.bpm, key: a.key }) } : s));
    }).catch(() => { /* Tempo und Tonart sind nur Anzeige */ });
  };

  // „In Sampler übernehmen“: gewähltes, sonst erstes freies Pad.
  useEffect(() => {
    if (takeoverRequest?.pluginId !== 'sampler') return;
    const free = firstFreePad(pads);
    loadPad(sel ?? (free < 0 ? 0 : free), takeoverRequest.sample);
    clearTakeoverRequest();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- nur auf eine neue Übernahme reagieren
  }, [takeoverRequest]);

  /** Letzte 60 s Main in das gewählte (sonst erste freie) Pad; die Aufnahme geht in die Bibliothek. */
  const capture = async () => {
    if (capturing) return;
    const idx = sel ?? firstFreePad(pads);
    if (idx < 0) { setNotice(`Alle Pads in Bank ${bank} sind belegt – erst ein Pad leeren.`); return; }
    setCapturing(true);
    setNotice(null);
    try {
      const outcome = captureToClip(await audioEngine.captureNow(readProjectTimeSignature()));
      if (!('clip' in outcome)) { setNotice(outcome.reason); return; }
      const { clip } = outcome;
      const url = URL.createObjectURL(clip.blob), id = `capture-${Date.now().toString(36)}-${idx}`;
      const name = `CAP ${String(idx + 1).padStart(2, '0')}`;
      addSample({ id, name, category: 'mids', type: 'Capture', url, description: `Aufnahme aus Main, ${clip.seconds.toFixed(1)} s`, tags: ['capture'], parameters: {} });
      updatePad(idx, { ...emptyPad(idx), name, url, sampleId: id, seconds: clip.seconds, loop: true });
      setSel(idx);
      setNotice(`${clip.seconds.toFixed(1)} s in Pad ${idx + 1} (Bank ${bank}) aufgenommen.`);
    } catch (e) {
      setNotice(`Capture fehlgeschlagen: ${(e as Error).message}`);
    } finally {
      setCapturing(false);
    }
  };

  const slice = async (i: number) => {
    const pad = pads[i], mode = SLICE_MODES.find(([id]) => id === sliceMode)?.[2] ?? 'auto';
    if (!pad.url) return;
    try {
      const bounds = await audioEngine.synti.slice(pad.url, mode, pad.start, pad.end);
      const parts = Math.min(bounds.length - 1, 16 - i);
      if (parts < 2) { setNotice(mode === 'auto' ? 'Keine weiteren Anschläge gefunden – in gleiche Teile schneiden?' : 'Kein Platz: ein Pad weiter vorn wählen.'); return; }
      change((s) => ({ ...s, pads: spreadSlices(s.pads, bank, i, bounds) }));
      setNotice(`${parts} Slices auf Pad ${i + 1}–${i + parts}${parts < bounds.length - 1 ? ` (${bounds.length - 1 - parts} ohne Platz)` : ''}.`);
    } catch (e) {
      setNotice(`Slice fehlgeschlagen: ${(e as Error).message}`);
    }
  };

  const toggleSeq = (pad: number, at: number) => change((s) => {
    const key = `${s.bank}:${pad}`, old = s.seqs[key] ?? [];
    return { ...s, seqs: { ...s.seqs, [key]: Array.from({ length: Math.max(s.seqCount, old.length) }, (_, k) => (k === at ? !old[k] : !!old[k])) } };
  });

  const selPad = sel !== null ? pads[sel] : null;
  const hitPad = (i: number) => { setSel(i); playSamplerPad(bank, i); };
  const setBank = (next: SamplerBank) => { setSel(null); setNotice(null); change((s) => ({ ...s, bank: next })); };
  const pressStep = (pad: number, at: number) => { setSel(pad); setSelStep(at); toggleSeq(pad, at); };
  // Spuren im Raster: Pads mit Klang oder Muster in dieser Bank und das gewählte.
  const rows = pads.map((_, i) => i).filter((i) => i === sel || pads[i].url || (seqs[seqKey(i)] ?? []).some(Boolean));
  const padInfo = (p: SamplerPad) => (p.url
    ? [p.loop && '∞', p.reverse && 'RVS', p.pitch !== 0 && `${signed(p.pitch)}`].filter(Boolean).join(' ')
    : 'LEER');
  const span = (label: string, key: 'start' | 'end' | 'loopStart' | 'loopEnd', min: number, max: number, def: number, title: string) => selPad && sel !== null && (
    <AmKnob size="xs" value={selPad[key]} min={min} max={max} def={def} display={percent(selPad[key])} label={label} title={title}
      onChange={(v) => updatePad(sel, { [key]: Math.round(v * 10000) / 10000 })} />
  );

  return (
    <div className="am-rackrow">
      {big && (
        <SyntiBigView {...big} status={notice ?? (selPad ? `Pad ${(sel ?? 0) + 1}` : 'Pad wählen')}
          surface={(
            <div className="bv-pads" role="group" aria-label="Pads" style={{ ['--n' as string]: 8 }}>
              {pads.map((p, i) => (
                <button key={i} type="button" style={{ ['--pc' as string]: PAD_COLORS[i] }} aria-pressed={sel === i} disabled={big.disabled}
                  aria-label={`Pad ${i + 1}${p.url ? `, ${p.name}` : ''}`} {...onTouch(() => hitPad(i))}>{p.url ? p.name : i + 1}</button>
              ))}
            </div>
          )}
          row={(['A', 'B'] as const).map((b) => <BvToggle key={b} on={bank === b} label={b} title={`Pad-Bank ${b}`} disabled={big.disabled} onClick={() => setBank(b)} />)}
          side={<>
            <AmKnob size="l" value={selPad?.pitch ?? 0} min={-24} max={24} def={0} unit="int" label="Pitch" title="Tonhöhe des Pads in Halbtönen" disabled={big.disabled || !selPad?.url} onChange={(v) => { if (sel !== null) updatePad(sel, { pitch: Math.round(v) }); }} />
            <BvToggle on={!!selPad?.loop} label="Loop" title="Schleife; Pad erneut antippen hält sie an" disabled={big.disabled || !selPad?.url} onClick={() => { if (sel !== null) updatePad(sel, { loop: !pads[sel].loop }); }} />
            <BvToggle on={!!selPad?.reverse} label="Reverse" title="Rückwärts abspielen" disabled={big.disabled || !selPad?.url} onClick={() => { if (sel !== null) updatePad(sel, { reverse: !pads[sel].reverse }); }} />
            <BvToggle on={sampler.quantize} label="Muster" title="Muster der Pads mit Main abspielen" disabled={big.disabled} onClick={() => change((s) => ({ ...s, quantize: !s.quantize }))} />
          </>}
          steps={Array.from({ length: seqCount }, (_, i) => ({ on: sel !== null && !!seqs[seqKey(sel)]?.[i] }))} stepsLabel={sel === null ? 'Steps' : `Steps Pad ${sel + 1}`} stepsDisabled={sel === null}
          onStep={(i) => { if (sel !== null) pressStep(sel, i); }} stepNow={step} color={sel === null ? 'var(--c)' : PAD_COLORS[sel]} />
      )}
      <AmCard title="Pads · 16" style={{ width: 236 }}
        right={(
          <button type="button" onClick={() => { void capture(); }} disabled={capturing} className={`am-tg am-cue ${capturing ? 'am-on' : ''}`} title="Letzte 60 s Main in das gewählte Pad aufnehmen">
            ● CAPTURE
          </button>
        )}>
        <div className="am-c-pads">
          {pads.map((p, i) => (
            <button key={`${bank}:${i}`} type="button" aria-label={`Pad ${i + 1}: ${p.name}`} aria-pressed={sel === i}
              title={`${p.name} · ${padInfo(p)}${p.bpm || p.key ? ` · ${p.bpm ?? ''} ${p.key ?? ''}` : ''}`}
              onPointerDown={() => { if (!pendingSample) hitPad(i); }}
              onClick={(e) => {
                // Angetipptes Bibliotheks-Sample (Touch) hat Vorrang; Tastatur löst hier aus.
                if (pendingSample) { loadPad(i, pendingSample); setPendingSample(null); return; }
                if (e.detail === 0) hitPad(i);
              }}
              onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; }}
              onDrop={(e) => {
                e.preventDefault();
                try { loadPad(i, JSON.parse(e.dataTransfer.getData('application/json')) as AudioSample); } catch { setNotice('Das ist kein Klang aus der Bibliothek.'); }
              }}
              className={`am-pad ${p.url ? '' : 'am-c-empty'} ${sel === i ? 'am-c-sel' : ''}`}
              style={{ ['--pc' as string]: PAD_COLORS[i] }}>
              <span>{p.url ? p.name : String(i + 1).padStart(2, '0')}</span>
              {p.url && <small>{padInfo(p)}</small>}
            </button>
          ))}
        </div>
        {notice && <small className="am-hint" role="status" aria-live="polite" data-testid="sampler-capture-notice">{notice}</small>}
      </AmCard>

      <AmCard title={selPad ? `Pad ${String((sel ?? 0) + 1).padStart(2, '0')} · Bank ${bank}` : `Pad · Bank ${bank}`} style={{ width: 300 }}
        right={selPad?.url ? <span className="am-vb">{[selPad.bpm && Math.round(selPad.bpm), selPad.key].filter(Boolean).join(' · ') || '—'}</span> : undefined}>
        {sel !== null && selPad ? (
          <>
            <div className="am-c-row">
              <SoundPicker label="Klang auf Pad laden" empty="+ KLANG LADEN" value={selPad.url ? { url: selPad.url, name: selPad.name } : undefined} onPick={(s) => loadPad(sel, s)} />
              {selPad.url && <button type="button" className="am-tg am-m" title="Pad leeren" onClick={() => change((s) => ({ ...s, pads: { ...s.pads, [bank]: s.pads[bank].map((p, i) => (i === sel ? emptyPad(i) : p)) } }))}>LEEREN</button>}
            </div>
            {selPad.url && (
              <>
                <SampleWave pad={selPad} />
                <div className="am-c-row">
                  <AmToggle on={selPad.loop} title="Schleife; Pad erneut antippen hält sie an" onClick={() => updatePad(sel, { loop: !selPad.loop })}>LOOP</AmToggle>
                  <AmToggle on={selPad.reverse} kind="m" title="Rückwärts abspielen" onClick={() => updatePad(sel, { reverse: !selPad.reverse })}>REVERSE</AmToggle>
                  <select className="am-sel am-c-grow" aria-label="Slice-Art" value={sliceMode} onChange={(e) => setSliceMode(e.target.value)}>
                    {SLICE_MODES.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                  </select>
                  <button type="button" className="am-tg" title="Klang schneiden und auf dieses und die folgenden Pads verteilen" onClick={() => { void slice(sel); }}>SLICE</button>
                </div>
                <div className="am-c-row">
                  <AmKnob size="xs" value={selPad.pitch} min={-24} max={24} def={0} unit="int" label="Pitch" title="Tonhöhe in Halbtönen" onChange={(v) => updatePad(sel, { pitch: Math.round(v) })} />
                  <AmKnob size="xs" value={selPad.level} min={0} max={1.5} def={0.9} unit="pct" label="Pegel" title="Pegel des Pads" onChange={(v) => updatePad(sel, { level: Math.round(v * 100) / 100 })} />
                  <AmKnob size="xs" value={selPad.pan} min={-1} max={1} def={0} unit="bi" label="Pan" title="Panorama des Pads" onChange={(v) => updatePad(sel, { pan: Math.round(v * 100) / 100 })} />
                  {span('Start', 'start', 0, 1 - MIN_SPAN, 0, 'Anfang des Ausschnitts')}
                  {span('Ende', 'end', 0, 1, 1, 'Ende des Ausschnitts')}
                </div>
                {selPad.loop && (
                  <div className="am-c-row" role="group" aria-label="Schleife">
                    {span('L-Start', 'loopStart', selPad.start, selPad.end, selPad.start, 'Anfang der Schleife')}
                    {span('L-Ende', 'loopEnd', selPad.start, selPad.end, selPad.end, 'Ende der Schleife')}
                    <AmKnob size="xs" value={selPad.cross} min={0} max={200} def={10} display={`${Math.round(selPad.cross)}ms`} label="Blende" title="Überblendung an der Schleifennaht" onChange={(v) => updatePad(sel, { cross: Math.round(v) })} />
                  </div>
                )}
              </>
            )}
          </>
        ) : (
          <span className="am-hint">Pad antippen oder Klang auf ein Pad ziehen.</span>
        )}
      </AmCard>

      <AmCard title={`Step-Sequenzer · Bank ${bank}`} style={{ flex: 1, minWidth: 420 }}
        right={<span className="am-c-stat" data-live-value="step">{step < 0 ? 'STEHT' : `STEP ${step + 1}/${seqCount}`}</span>}>
        <div className="am-c-row">
          <AmToggle on={sampler.quantize} kind="sync" onClick={() => change((s) => ({ ...s, quantize: !s.quantize }))} title="Muster der Pads mit Main abspielen">MUSTER</AmToggle>
          <AmSeg<SamplerBank> label="Bank" value={bank} onChange={setBank} options={[['A', 'BANK A'], ['B', 'BANK B']]} />
          <AmSeg label="Steps" value={String(seqCount) as '16' | '32'} onChange={(v) => change((s) => ({ ...s, seqCount: v === '32' ? 32 : 16 }))} options={[['16', '16'], ['32', '32']]} />
          {sel !== null && seqs[seqKey(sel)]?.[selStep] && selStep < seqCount && (
            <AmKnob size="xs" value={stepPitches[seqKey(sel)]?.[selStep] ?? 0} min={-12} max={12} def={0} unit="int"
              label={`St ${selStep + 1}`} title={`Tonhöhe von Schritt ${selStep + 1}`}
              onChange={(v) => change((s) => ({ ...s, stepPitches: { ...s.stepPitches, [seqKey(sel)]: { ...s.stepPitches[seqKey(sel)], [selStep]: Math.round(v) } } }))} />
          )}
        </div>
        <div className="am-c-seqbox" data-live-value="step-sequencer">
          {rows.length === 0 ? (
            <span className="am-hint">Pad wählen – dann Steps setzen.</span>
          ) : (
            <div className="am-c-seq am-c-st" style={{ ['--n' as string]: seqCount }}>
              {rows.map((i) => (
                <React.Fragment key={i}>
                  <button type="button" className={`am-c-trk ${sel === i ? 'am-on' : ''}`} style={{ ['--c' as string]: PAD_COLORS[i] }}
                    onClick={() => setSel(i)} title={`Spur Pad ${i + 1} wählen`}>
                    {String(i + 1).padStart(2, '0')}
                  </button>
                  {Array.from({ length: seqCount }, (_, s) => {
                    const on = seqs[seqKey(i)]?.[s] ?? false, pitch = stepPitches[seqKey(i)]?.[s] ?? 0;
                    return (
                      <button type="button" key={s}
                        aria-label={`Pad ${i + 1} Step ${s + 1}`} aria-pressed={on}
                        onClick={() => pressStep(i, s)}
                        className={`am-stp ${on ? 'am-v2' : ''} ${s % 4 === 0 ? 'am-q' : ''} ${step === s ? 'am-ph' : ''} ${sel === i && selStep === s ? 'am-c-pick' : ''}`}
                        style={{ ['--c' as string]: PAD_COLORS[i] }}>
                        {on && pitch !== 0 ? signed(pitch) : ''}
                      </button>
                    );
                  })}
                </React.Fragment>
              ))}
            </div>
          )}
        </div>
      </AmCard>
    </div>
  );
});
