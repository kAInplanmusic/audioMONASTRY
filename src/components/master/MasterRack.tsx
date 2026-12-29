/**
 * masterMONK · Rack-Modul (Vorlage public/uidesign/uiübersichtapp.jpg, Zeile 15)
 * ==========================================================================
 * Preset · Messung gegen Ziel · Eingang & Klang, darunter die Mastering-Kette (Betreiber 2026-12-29):
 * 15-Band-EQ → Sättigung/Exciter → Multiband → Bus-Kompressor → Stereobild → Limiter.
 * Stand in der Session (`writePluginSettings('master', …)`, Kette im Abschnitt `suite`).
 *
 * Wirkung:
 * - Main, PA und Monitor: `target_loudness` + Opt-in `loudness_follow` („Lautheit
 *   angleichen“, Vorgabe aus) lesen Backend-Main und Monitor aus der Session
 *   (`core/dsp/loudnessFollow`); dazu Summenpegel und Limiter (`backendMain`).
 * - Nur Export: Ceiling (`limiter_threshold`) und Stärke (`strength`) über den Bounce
 *   (`plugins/bounceSettings`); Main und PA halten fest −1 dBTP.
 * - Main, PA, Monitor und Export: Input, Low Cut (10 Hz = aus), Tilt (`core/dsp/masterTone`) sowie
 *   Attack/Release (Main und Monitor: Kompressorstufe; Export: Limiter). Betreiber 2026-12-29.
 * - Mastering-Kette (`core/dsp/masterSuite`): Main, PA, Monitor und Export. Presets setzen den 15-Band-EQ;
 *   ist er an, ist eqMONK umgangen (AGENTS.md #7/#8).
 *
 * TODO J6: Zielprofil (Streaming/Club/Eigenes, `targetProfile` in der Session,
 * nur Halter) setzt Ziel + Ceiling; Vorschlag aus der integrierten Lautheit;
 * pegelgleicher A/B nur im lokalen Monitor (`audioEngine.setMasterCompare`).
 */
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { audioEngine } from '../../utils/audioEngine';
import { isPluginSettingsHolder, readPluginSettings, writePluginSettings } from '../../utils/pluginSettings';
import { useLivePluginSettings } from '../../hooks/useLivePluginSettings';
import { MASTERING_PRESETS } from '../../data/masteringPresets';
import { useBackendWaveform } from '../../hooks/useBackendWaveform';
import { AmCard, AmKnob, AmToggle } from '../am/amUi';
import { setCanonicalPluginParameter } from '../../plugins/canonicalPluginParameters';
import { CompareWindow } from '../eqCompare';
import { applyMasterProfile, formatMasterSuggestion, IntegratedLoudness, MASTER_PROFILES, MasterLevelMatch, masterSuggestionDb, type MasterAbSlot, type MasterProfileKey } from '../../plugins/masterProfiles';
import { presetEq } from '../../core/dsp/masterSuiteSettings';
import { MasterEqCard } from './MasterEqCard';
import { SuiteStageCards, useSuite } from './SuiteControls';
import { MASTER_ADAPTER_PARAMS, masterLoudnessFollow, resolveMasterSettings, type MasterMe, type MasterPresetKey, type MasterRaw } from '../../plugins/bounceSettings';

type PresetKey = MasterPresetKey;

function restore(raw: MasterRaw | null = readPluginSettings<MasterRaw>('master')) {
  return resolveMasterSettings(raw);
}

/** Limiter-Parameter des Rack-Stands an den kanonischen Adapter (nur Halter). */
function pushMasterLimiterParams(me: Partial<Record<(typeof MASTER_ADAPTER_PARAMS)[number] | 'loudness_follow', unknown>>): void {
  for (const name of MASTER_ADAPTER_PARAMS) {
    const value = me[name];
    if (typeof value === 'number' && Number.isFinite(value)) setCanonicalPluginParameter('master', { name, value });
  }
  if ('loudness_follow' in me) setCanonicalPluginParameter('master', { name: 'loudness_follow', value: masterLoudnessFollow(me) });
}

/** Arbeit der Master-Stufe im fertigen Backend-Main (Kompressorstufe, dann Limiter); ohne Messung kein Ersatzwert. */
function MainStageReadout({ follow }: { follow: boolean }) {
  const { value, state } = useBackendWaveform();
  if (state !== 'live' || !value) return <span className="am-hint" data-testid="master-reduction">Pegelreduktion Main: keine Messung</span>;
  const { compressorDb, limiterDb, makeupDb } = value;
  return (
    <>
      <span className="am-hint" data-testid="master-reduction" title="Größte Absenkung im fertigen Main: Kompressorstufe, danach True-Peak-Limiter">
        {compressorDb === null || limiterDb === null ? 'Pegelreduktion Main: Limiter aus'
          : `Pegelreduktion Main: Kompressor ${compressorDb.toFixed(1)} · Limiter ${limiterDb.toFixed(1)} dB`}
      </span>
      {(follow || makeupDb !== 0) && <span className="am-hint" data-testid="master-makeup">Angleichung Main: {makeupDb >= 0 ? '+' : '−'}{Math.abs(makeupDb).toFixed(1)} dB</span>}
    </>
  );
}

export const MasterRack = React.memo(function MasterRack() {
  const [init] = useState(restore);
  const [preset, setPreset] = useState<PresetKey>(init.preset);
  const [me, setMe] = useState<MasterMe & { loudness_follow?: number }>(init.me);
  const { suite, patch: patchSuite } = useSuite('master');
  const [lufs, setLufs] = useState(0);
  const [meter, setMeter] = useState<{ momentary: number; truePeakDb: number } | null>(null);
  const [profile, setProfile] = useState<MasterProfileKey>(init.profile);
  const [integrated, setIntegrated] = useState<number | null>(null);
  const [abActive, setAbActive] = useState(false);
  const [abSlot, setAbSlot] = useState<MasterAbSlot>('B');
  const [abGainDb, setAbGainDb] = useState(0);
  const integratedRef = useRef(new IntegratedLoudness());
  const levelMatchRef = useRef(new MasterLevelMatch());
  const compareWindowRef = useRef(new CompareWindow(100));
  const holder = isPluginSettingsHolder('master');

  useEffect(() => {
    pushMasterLimiterParams({ ...init.me, loudness_follow: masterLoudnessFollow(init.me) ? 1 : 0 });
  }, [init]);
  // Externer Session-Stand (Undo/Redo, KI-Delegation) → Anzeige und Engine
  useLivePluginSettings<MasterRaw>('master', (raw) => {
    const next = restore(raw);
    pushMasterLimiterParams({ ...next.me, loudness_follow: masterLoudnessFollow(next.me) ? 1 : 0 });
    setPreset(next.preset); setMe(next.me); setProfile(next.profile);
  });
  useEffect(() => {
    writePluginSettings('master', { activePreset: preset, masterMe: me, targetProfile: profile });
  }, [preset, me, profile]);
  // Messung: Short-term für die Anzeige, Momentary → integrierte Lautheit (nur
  // während B ohne Ausgleich spielt, sonst würde A/B die Messung verfälschen).
  const abRef = useRef({ active: false, slot: 'B' as MasterAbSlot, gain: 0 });
  useLayoutEffect(() => { abRef.current = { active: abActive, slot: abSlot, gain: abGainDb }; });
  useEffect(() => {
    const id = window.setInterval(() => {
      setLufs(audioEngine.getLufsValue());
      const v = audioEngine.readMeterValues();
      setMeter(v ? { momentary: v.lufsM, truePeakDb: 20 * Math.log10(Math.max(1e-6, v.truePeakL, v.truePeakR)) } : null);
      if (!v) return;
      const ab = abRef.current;
      if (!ab.active || (ab.slot === 'B' && ab.gain === 0)) {
        integratedRef.current.add(v.lufsM);
        setIntegrated(integratedRef.current.value);
      }
      if (ab.active) {
        const lm = levelMatchRef.current;
        const inWindow = compareWindowRef.current.push(ab.gain);
        if (inWindow === null) return;
        lm.record(ab.slot, v.lufsS, inWindow);
        const next = lm.gainFor(ab.slot);
        if (Math.abs(next - ab.gain) >= 0.5) {
          setAbGainDb(next);
          audioEngine.setMasterCompare(ab.slot === 'A', next);
        }
      }
    }, 100);
    return () => window.clearInterval(id);
  }, []);
  // A/B: nur lokaler Monitor, flüchtig. Ende = wieder exakt B ohne Ausgleich.
  useEffect(() => {
    if (!abActive) return undefined;
    compareWindowRef.current = new CompareWindow(100);
    const g = levelMatchRef.current.gainFor(abSlot);
    setAbGainDb(g);
    audioEngine.setMasterCompare(abSlot === 'A', g);
    return () => {
      audioEngine.setMasterCompare(false, 0);
      setAbGainDb(0);
    };
  }, [abActive, abSlot]);
  useEffect(() => {
    if (!abActive) levelMatchRef.current.reset();
  }, [abActive]);

  const setParam = (k: keyof MasterMe, v: number) => {
    // Ziel/Ceiling von Hand = eigenes Profil (sonst überschriebe das Profil den Wert).
    if (k === 'target_loudness' || k === 'limiter_threshold') setProfile('custom');
    setMe((p) => ({ ...p, [k]: v }));
    pushMasterLimiterParams({ [k]: v });
  };
  const follow = masterLoudnessFollow(me);
  const toggleFollow = () => {
    const v = follow ? 0 : 1;
    setMe((p) => ({ ...p, loudness_follow: v }));
    pushMasterLimiterParams({ loudness_follow: v });
  };
  const applyPreset = (k: PresetKey) => {
    const p = MASTERING_PRESETS[k];
    // Opt-in bleibt beim Presetwechsel erhalten (nicht Teil der Presets).
    const next = { ...applyMasterProfile(p.master_me, profile), loudness_follow: follow ? 1 : 0 };
    setPreset(k);
    setMe(next);
    patchSuite('eq', { ...presetEq(p.eq), qs: undefined, types: undefined });
    pushMasterLimiterParams(next);
  };
  const applyProfile = (k: MasterProfileKey) => {
    if (!holder) return;
    const next = { ...applyMasterProfile(me, k), loudness_follow: follow ? 1 : 0 };
    setProfile(k);
    setMe(next);
    pushMasterLimiterParams(next);
  };
  const suggestion = masterSuggestionDb(integrated, me.target_loudness);

  const hasLufs = Number.isFinite(lufs) && lufs > -70 && lufs !== 0;
  const pos = (v: number) => `${Math.max(0, Math.min(100, ((v + 30) / 30) * 100))}%`;

  return (
    <div className="am-rackrow" data-testid="master-rack">
      <AmCard title="Preset" style={{ width: 170 }}>
        <select className="am-sel" aria-label="Mastering-Preset" value={preset} onChange={(e) => applyPreset(e.target.value as PresetKey)}>
          {(Object.keys(MASTERING_PRESETS) as PresetKey[]).map((k) => <option key={k} value={k}>{MASTERING_PRESETS[k].name}</option>)}
        </select>
        <div className="am-chainmini" aria-label="Kette">
          {['Eingang', 'EQ 15', 'Sättigung', 'Multiband', 'Bus-Comp', 'Stereo', 'Limiter'].map((n, i) => (
            <React.Fragment key={n}>{i > 0 && <span>→</span>}<b>{n}</b></React.Fragment>
          ))}
        </div>
      </AmCard>
      <AmCard title="Lautheit · Main + PA" style={{ flex: 1, minWidth: 250 }}>
        <div className="am-loud">
          <div className="am-big">{hasLufs ? lufs.toFixed(1) : '–'}<small> LUFS</small></div>
          <div className="am-loudbar" aria-label={`Lautheit ${hasLufs ? lufs.toFixed(1) : 'keine Messung'}, Ziel ${me.target_loudness}`}>
            <i style={{ width: hasLufs ? pos(lufs) : '0%' }} />
            <b style={{ left: pos(me.target_loudness) }} title={`Ziel ${me.target_loudness} LUFS`} />
          </div>
          <span className="am-hint am-mono" data-testid="master-meter" title="Dein Abhören: Momentary (400 ms), Short-term (3 s) und True Peak">
            M {meter && meter.momentary > -70 ? meter.momentary.toFixed(1) : '–'} · S {hasLufs ? lufs.toFixed(1) : '–'} LUFS · TP {meter && meter.truePeakDb > -100 ? meter.truePeakDb.toFixed(1) : '–'} dBTP
          </span>
          <MainStageReadout follow={follow} />
          <select className="am-sel" aria-label="Zielprofil" value={profile} disabled={!holder} onChange={(e) => applyProfile(e.target.value as MasterProfileKey)}>
            {(Object.keys(MASTER_PROFILES) as MasterProfileKey[]).map((k) => <option key={k} value={k}>{MASTER_PROFILES[k].name}</option>)}
          </select>
          <span className="am-hint" data-testid="master-suggestion" title="Integrierte Lautheit (BS.1770) gegen Ziel. Streaming-Dienste gleichen meist auf etwa −14 LUFS an (Zielprofil Streaming).">
            Integriert {integrated !== null ? integrated.toFixed(1) : '–'} LUFS · {formatMasterSuggestion(suggestion)}
          </span>
          <div className="am-knobs" style={{ alignItems: 'center', justifyContent: 'flex-start' }}>
            <AmKnob size="s" gold value={me.target_loudness} min={-20} max={-6} def={-10} unit="db" label="Ziel LUFS" title="Ziel-Lautheit" onChange={(v) => setParam('target_loudness', v)} />
            <AmToggle
              on={follow}
              onClick={toggleFollow}
              disabled={!holder}
              ariaLabel="Lautheit angleichen"
              title="Regelt den Pegel von Main, PA und Export vor dem Limiter langsam (±12 dB, 2 dB/s) auf das Ziel. Aus: Ziel nur als Anzeige."
            >
              Lautheit angleichen
            </AmToggle>
            <AmToggle on={abActive} onClick={() => { setAbActive((v) => !v); setAbSlot('B'); }} ariaLabel="A/B-Vergleich" title="Nur dein lokales Abhören: A = ohne Mastering (pegelgleich zu B), B = gemastert.">A/B</AmToggle>
            {abActive && (
              <AmToggle on={abSlot === 'A'} onClick={() => setAbSlot((s) => (s === 'A' ? 'B' : 'A'))} ariaLabel="A oder B hören" title={`Hörst ${abSlot}${abSlot === 'A' ? ` (Ausgleich ${abGainDb.toFixed(1)} dB)` : ''}`}>
                {abSlot === 'A' ? 'A · Bypass' : 'B · Master'}
              </AmToggle>
            )}
          </div>
        </div>
      </AmCard>
      <AmCard title="Nur Export" style={{ width: 170 }}>
        <div className="am-knobs">
          <AmKnob size="s" value={me.strength} min={0} max={100} def={60} unit="int" label="Stärke" title="Stärke der Kompression im Export" onChange={(v) => setParam('strength', v)} />
          <AmKnob size="s" value={me.limiter_threshold} min={-6} max={0} def={-1} unit="db" label="Ceiling" title="Limiter-Obergrenze (True Peak) im Export" onChange={(v) => setParam('limiter_threshold', v)} />
        </div>
        <span className="am-hint">Main und PA halten fest −1 dBTP.</span>
      </AmCard>
      <AmCard title="Eingang & Klang · Main + PA" style={{ flex: 1, minWidth: 240 }}>
        <div className="am-knobs">
          <AmKnob size="s" value={me.input_gain} min={-12} max={12} def={0} unit="db" label="Input" title="Eingangspegel des Masterings (gerampt, vor dem Limiter)" onChange={(v) => setParam('input_gain', v)} />
          <AmKnob size="s" value={me.highpass_freq} min={10} max={120} def={10} log unit="hz" label="Low Cut" title="Tiefe Störanteile abschneiden (12 dB/Oktave); 10 Hz = aus" onChange={(v) => setParam('highpass_freq', v)} />
          <AmKnob size="s" value={me.tilt_gain} min={-6} max={6} def={0} unit="db" label="Tilt" title="Klang kippen um 1 kHz: dunkel ↔ hell" onChange={(v) => setParam('tilt_gain', v)} />
          <AmKnob size="s" value={me.attack} min={0.5} max={30} def={10} unit="int" label="Attack" title="Attack der Kompressorstufe in ms" onChange={(v) => setParam('attack', v)} />
          <AmKnob size="s" value={me.release} min={20} max={300} def={50} unit="int" label="Release" title="Release der Kompressorstufe in ms" onChange={(v) => setParam('release', v)} />
        </div>
        <span className="am-hint">Wirkt auf Main, PA, dein Abhören und den Export.</span>
      </AmCard>
      <MasterEqCard raw={suite.eq} patch={patchSuite} disabled={!holder} />
      <SuiteStageCards pluginId="master" suite={suite} patch={patchSuite} disabled={!holder} />
    </div>
  );
});
