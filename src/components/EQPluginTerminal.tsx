import React, { useEffect, useMemo, useRef, useState } from 'react';
import { controlBus } from '../core/events/ControlBus';
import { EQ_GAINS_CHANGED_EVENT } from '../core/audio/eqGainShift';
import { usePluginState } from '../hooks/usePluginState';
import { audioEngine } from '../utils/audioEngine';
import { readPluginSettings, writePluginSettings } from '../utils/pluginSettings';
import { useLivePluginSettings } from '../hooks/useLivePluginSettings';
import { useMasterEqOverride } from '../hooks/useMasterEqOverride';
import { webRTCManager } from '../utils/WebRTCManager';
import { AmCard, AmKnob, AmSeg, AmToggle } from './am/amUi';
import {
  EQ_BAND_COUNT, EQ_BANDS, EQ_BAND_TYPES, EQ_CHANNEL_MODES, EQ_CUT_SLOPES, EQ_DEFAULT_SLOPE, eqTypeUsesGain, isEqBandType,
  sanitizeEqPreampDb, sanitizeEqSafeStartDb, sanitizeEqSlope, isEqBandSet, toEqBandQs, toEqBandValues, type EqBandType, type EqChannelMode,
  EQ_DEFAULT_DESIGN,
} from '../../shared/eqBands';
import { eqForeignLoad, eqTerminalCurveDb, eqTerminalPreampSuggestion, sanitizeEqDesign, type EqDesign } from './eqTerminalCurve';
import { CompareWindow, EqLevelMatch, eqAbChannels, eqAbSlopes, eqAbTypes, eqSessionSettings, swapEqAbSlots, type EqAbStore } from './eqCompare';

/**
 * eqMONK · Rack-Modul (Vorlage public/uidesign/uiübersichtapp.jpg, Zeile 13)
 * =========================================================================
 * 10-Band-EQ direkt auf dem Main, sonst nichts (Betreiber 2026-12-29; SSOT
 * shared/eqBands.ts). Ist der EQ von masterMONK an, ist dieser hier umgangen:
 * - links Preset · A/B-Vergleich · FLAT · Bypass
 * - Mitte farbige ECHTE Frequenzgang-Kurve (`shared/eqMath.ts`, dieselbe
 *   Rechnung wie Engine und Bounce-Adapter, inkl. Vorpegel) mit
 *   Bandpunkten über dem Analyzer (Fan-out-Tap am Ausgang), darunter die
 *   10 Mini-Fader (Ziehen/Mausrad/Pfeiltasten/Doppelklick = 0 dB)
 * - rechts Werte des gewählten Bands (Gain, Q, Typ/Steilheit – TODO 2.4 C2,
 *   nur der Halter wählt) und Vorpegel mit
 *   Empfehlung (`recommendPreamp`), „übernehmen“ nur für den Halter
 * Stand in der Session (`writePluginSettings('eq', …)`).
 */

const BAND_COUNT = EQ_BAND_COUNT;

const BANDS = EQ_BANDS.map(({ freq, q, type }) => {
  const label = freq < 1000 ? `${freq}Hz` : `${(freq / 1000).toFixed(1).replace(/\.0$/, '')}kHz`;
  return { freq, label, q, type };
});
/** Standard-Güte je Band (SSOT). */
const DEFAULT_QS = BANDS.map((b) => b.q);

const PRESETS: Record<string, { label: string; gains: number[] }> = {
  FLAT:    { label: 'Flat',      gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  'BASS+': { label: 'Bass+',     gains: [5.5, 2, 3, 0.5, 0, 0, 0, 0, 0, 0] },
  SUB:     { label: 'Sub',       gains: [7.5, 1, 1.5, 0, 0, 0, 0, 0, 0, 0] },
  VOCAL:   { label: 'Vocal',     gains: [-2, -1, -0.5, 1, 2, 3, 1.5, 1.5, 0, 2.5] },
  BRIGHT:  { label: 'Bright',    gains: [0, 0, 0, -1, -1, 0, 0.5, 1.5, 2, 6] },
  WARM:    { label: 'Warm',      gains: [2, 1, 1, 0, -1, -1, 0, 0, 0, -2.5] },
  LOUD:    { label: 'Loudness',  gains: [3.5, 1, 2, 1, 1, 1, 1.5, 3, 1.5, 4] },
  SMART:   { label: 'AI-Smart',  gains: [1, 1, 1.5, 1, 0, -1, 0, 1, 1, 3.5] },
};

const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));
const round01 = (v: number) => Math.round(v * 10) / 10;

const BAND_TYPE_LABEL: Record<EqBandType, string> = {
  peaking: 'Glocke', lowshelf: 'Low-Shelf', highshelf: 'High-Shelf', highpass: 'Low-Cut', lowpass: 'High-Cut',
  notch: 'Notch', bandpass: 'Bandpass', allpass: 'Allpass', tilt: 'Tilt',
};
/** TODO 2.4 C2: SSOT-Standardtypen und -steilheiten je Band. */
const DEFAULT_TYPES: EqBandType[] = BANDS.map((b) => b.type);
const DEFAULT_SLOPES: number[] = BANDS.map(() => EQ_DEFAULT_SLOPE);
const toTypes = (v: unknown): EqBandType[] =>
  (Array.isArray(v) && v.length === BAND_COUNT ? v.map((t, i) => (isEqBandType(t) ? t : DEFAULT_TYPES[i])) : DEFAULT_TYPES);
const toSlopes = (v: unknown): number[] =>
  (Array.isArray(v) && v.length === BAND_COUNT ? v.map((x) => sanitizeEqSlope(x)) : DEFAULT_SLOPES);
/** TODO 2.4 C3: Kanalmodus je Band (Standard Stereo). */
const DEFAULT_CHANNELS: EqChannelMode[] = BANDS.map(() => 'stereo');
const toChannels = (v: unknown): EqChannelMode[] => eqAbChannels(v);
const CHANNEL_LABEL: Record<EqChannelMode, string> = { stereo: 'S', mid: 'M', side: 'Si', left: 'L', right: 'R' };
const CHANNEL_TITLE: Record<EqChannelMode, string> = {
  stereo: 'Stereo (L und R)', mid: 'Mitte (L+R)/2', side: 'Seite (L−R)/2', left: 'nur links', right: 'nur rechts',
};
type Shapes = { types: EqBandType[]; slopes: number[]; channels: EqChannelMode[] };
/** Bypass/FLAT: SSOT-Standardtypen, 12 dB/Okt., Stereo. */
const BYPASS_SHAPES: Shapes = { types: DEFAULT_TYPES, slopes: DEFAULT_SLOPES, channels: DEFAULT_CHANNELS };

// ---------------------------------------------------------------------------
// Kurven-Geometrie
// ---------------------------------------------------------------------------

const CV_W = 900;
const CV_H = 140;
const F_MIN = 20;
const F_MAX = 20000;
const DB_RANGE = 18;
const CURVE_STEP = 3;
const xOf = (f: number) => (Math.log10(f / F_MIN) / Math.log10(F_MAX / F_MIN)) * CV_W;
const fOf = (x: number) => F_MIN * Math.pow(F_MAX / F_MIN, clamp(x, 0, CV_W) / CV_W);
const yOf = (db: number) => CV_H / 2 - (clamp(db, -DB_RANGE, DB_RANGE) / DB_RANGE) * (CV_H / 2);
/** Farbe eines Bands (Regenbogen über das Spektrum). */
const bandHue = (i: number) => (190 + (i * 200) / (BAND_COUNT - 1)) % 360;
/** Frequenzen der Kurvenpunkte (ein Punkt je CURVE_STEP Pixel) und der Bandpunkte. */
const CURVE_FREQS: readonly number[] = Array.from({ length: Math.floor(CV_W / CURVE_STEP) + 1 }, (_, k) => fOf(k * CURVE_STEP));
const BAND_FREQS: readonly number[] = BANDS.map((b) => b.freq);
const GRID_FREQS = [30, 60, 100, 200, 500, 1000, 2000, 5000, 10000];

/** Nächstes Band zu einer Frequenz (logarithmischer Abstand). */
function nearestBand(f: number): number {
  let best = 0;
  let bestD = Infinity;
  BANDS.forEach((b, i) => {
    const d = Math.abs(Math.log(b.freq / f));
    if (d < bestD) { bestD = d; best = i; }
  });
  return best;
}

// ---------------------------------------------------------------------------
// Bedienelemente
// ---------------------------------------------------------------------------

function VFader({ value, onChange, disabled, selected, onSelect, label, hue }: {
  value: number; onChange: (v: number) => void; disabled?: boolean; selected?: boolean; onSelect: () => void; label: string; hue: number;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);

  const fromClientY = (clientY: number) => {
    const el = trackRef.current;
    if (!el) return value;
    const rect = el.getBoundingClientRect();
    const ratio = clamp(1 - (clientY - rect.top) / rect.height, 0, 1);
    return round01(ratio * 24 - 12);
  };

  return (
    <div
      ref={trackRef}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label="EQ-Gain"
      aria-valuemin={-12}
      aria-valuemax={12}
      aria-valuenow={value}
      aria-valuetext={`${label} ${value > 0 ? '+' : ''}${value.toFixed(1)} dB`}
      title={`${label} · ${value > 0 ? '+' : ''}${value.toFixed(1)} dB · Doppelklick = 0 dB`}
      onFocus={onSelect}
      onPointerDown={(e) => {
        onSelect();
        if (disabled) return;
        (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
        setDragging(true);
        onChange(fromClientY(e.clientY));
      }}
      onPointerMove={(e) => { if (dragging) onChange(fromClientY(e.clientY)); }}
      onPointerUp={() => setDragging(false)}
      onPointerCancel={() => setDragging(false)}
      onWheel={(e) => { if (!disabled) onChange(clamp(round01(value - Math.sign(e.deltaY) * 0.5), -12, 12)); }}
      onDoubleClick={() => { if (!disabled) onChange(0); }}
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === 'ArrowUp') onChange(clamp(round01(value + 0.5), -12, 12));
        if (e.key === 'ArrowDown') onChange(clamp(round01(value - 0.5), -12, 12));
        if (e.key === '0') onChange(0);
      }}
      className={`am-eqf ${selected ? 'am-on' : ''} ${disabled ? 'am-boff' : ''}`}
      style={{ ['--n' as string]: (value + 12) / 24, ['--bh' as string]: `hsl(${hue} 85% 62%)` }}
    >
      <i />
      <b />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Terminal
// ---------------------------------------------------------------------------

type AbStore = EqAbStore;
/** Gespeicherte Bandwerte auf die 10 Bänder bringen (alte 12er-/36er-Stände werden abgebildet). */
const toGains = (v: unknown): number[] => toEqBandValues(v, 0);
const toQs = (v: unknown): number[] => toEqBandQs(v);
const isBandArray = isEqBandSet;

export const EQPluginTerminal = React.memo(function EQPluginTerminal() {
  const { lockStatus } = usePluginState('eq', 'PRO');
  const overridden = useMasterEqOverride();
  const lockedByOther = lockStatus.active && lockStatus.lockedBy !== webRTCManager.userId;
  const isHolder = lockStatus.active && lockStatus.lockedBy === webRTCManager.userId;

  // Persistenz einmalig beim ersten Rendern laden – keine setState-Aufrufe im Effect.
  const [loadedEqState] = useState(() => {
    try {
      const parsed = readPluginSettings<{
        gains?: number[]; qs?: number[]; power?: boolean; preampDb?: number; safeStartDb?: number; types?: unknown; slopes?: unknown; channels?: unknown; design?: unknown;
        ab?: { slot?: unknown; other?: { gains?: unknown; qs?: unknown; types?: unknown; slopes?: unknown; channels?: unknown } | null };
      }>('eq', { legacyKey: 'eq-state' });
      if (parsed) {
        const gains = toGains(parsed.gains);
        const qs = toQs(parsed.qs);
        const o = parsed.ab?.other;
        const other: AbStore | null = o && isBandArray(o.gains) && isBandArray(o.qs)
          ? { gains: toGains(o.gains), qs: toQs(o.qs), types: eqAbTypes(o.types), slopes: eqAbSlopes(o.slopes), channels: eqAbChannels(o.channels) } : null;
        const slot: 'A' | 'B' = parsed.ab?.slot === 'B' ? 'B' : 'A';
        return {
          gains, qs, power: typeof parsed.power === 'boolean' ? parsed.power : true, slot, other,
          preampDb: sanitizeEqPreampDb(parsed.preampDb), safeStartDb: sanitizeEqSafeStartDb(parsed.safeStartDb),
          types: toTypes(parsed.types), slopes: toSlopes(parsed.slopes), channels: toChannels(parsed.channels),
          design: sanitizeEqDesign(parsed.design),
        };
      }
    } catch { /* ignore */ }
    return null;
  });
  const [power, setPower] = useState(loadedEqState?.power ?? true);
  const [gainValues, setGainValues] = useState<number[]>(loadedEqState?.gains ?? BANDS.map(() => 0));
  const [qValues, setQValues] = useState<number[]>(loadedEqState?.qs ?? DEFAULT_QS);
  // TODO 2.4 B3: Vorpegel (dB, ≤ 0) vor den Bändern, Stand in der Session.
  const [preampDb, setPreampDb] = useState<number>(loadedEqState?.preampDb ?? 0);
  // TODO 2.4 C6: Sicherheitsstart (dB, ≤ 0) nach fremdem Laden; Session-State, Halter bestätigt.
  const [safeStartDb, setSafeStartDb] = useState<number>(loadedEqState?.safeStartDb ?? 0);
  const safeStartRef = useRef(safeStartDb);
  // TODO 2.4 C4: Entwurf der Glocken (RBJ / Analog-genau = matched), Stand in der Session.
  const [design, setDesign] = useState<EqDesign>(loadedEqState?.design ?? EQ_DEFAULT_DESIGN);
  const designRef = useRef<EqDesign>(design);
  // TODO 2.4 C2: Filtertyp und Steilheit je Band (Stand in der Session).
  const [shapes, setShapes] = useState<Shapes>({
    types: loadedEqState?.types ?? DEFAULT_TYPES, slopes: loadedEqState?.slopes ?? DEFAULT_SLOPES,
    channels: loadedEqState?.channels ?? DEFAULT_CHANNELS,
  });
  /** Aktueller Typ-/Steilheitsstand für `pushEq` (Handler laufen vor dem Re-Render). */
  const shapesRef = useRef<Shapes>(shapes);
  // A/B-Vergleich: aktiver Slot + Stand des anderen Slots (beides in der Session).
  const [abSlot, setAbSlot] = useState<'A' | 'B'>(loadedEqState?.slot ?? 'A');
  const [abOther, setAbOther] = useState<AbStore | null>(loadedEqState?.other ?? null);
  // Gewähltes Band (nur Ansicht).
  const [sel, setSel] = useState(0);
  const lastGainsRef = useRef<number[]>(loadedEqState?.gains ?? BANDS.map(() => 0));
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasDrag = useRef(false);

  const pushEq = (gains: number[], qs: number[], pre: number, sh: Shapes = shapesRef.current) => {
    // TODO 2.4 C6: Sicherheitsstart als zusätzlicher Vorpegel (wie Backend-Main, gerampt); Bypass ohne.
    audioEngine.updateToneShiftEQ({
      preampDb: sh === BYPASS_SHAPES ? pre : pre + safeStartRef.current,
      bands: BANDS.map((b, i) => ({
        freq: b.freq,
        gain: gains[i],
        q: qs[i],
        type: sh.types[i],
      })),
      types: sh.types,
      slopes: sh.slopes,
      channels: sh.channels,
      design: designRef.current,
    });
  };

  // Geladene Werte genau einmal an die Engine pushen (Side-Effekt, kein setState).
  const didInitPushRef = useRef(false);
  useEffect(() => {
    if (didInitPushRef.current) return;
    didInitPushRef.current = true;
    pushEq(gainValues, qValues, power ? preampDb : 0, power ? shapesRef.current : BYPASS_SHAPES);
  }, [gainValues, qValues, power, preampDb]);

  // Direktbefehle (aiMONK-Regeln, `eq.shift_gain`) ändern die Gains außerhalb des Terminals.
  useEffect(() => controlBus.on<number[]>(EQ_GAINS_CHANGED_EVENT, (gains) => {
    lastGainsRef.current = gains;
    setGainValues(gains);
  }), []);

  // Offenes Terminal folgt dem Session-Stand (Undo/Redo, anderer Halter, KI):
  // Zustand übernehmen und die Bänder wie bei lokaler Änderung an die Engine
  // geben. Der übernommene Stand wird nicht zurückgeschrieben (kein Echo).
  const appliedRef = useRef<string | null>(null);
  useLivePluginSettings<{
    gains?: unknown; qs?: unknown; power?: unknown; preampDb?: unknown; safeStartDb?: unknown; types?: unknown; slopes?: unknown; channels?: unknown; design?: unknown;
    ab?: { slot?: unknown; other?: { gains?: unknown; qs?: unknown; types?: unknown; slopes?: unknown; channels?: unknown } | null };
  }>('eq', (s) => {
    const gains = toGains(s.gains);
    const qs = toQs(s.qs);
    const nextPower = typeof s.power === 'boolean' ? s.power : true;
    const o = s.ab?.other;
    const other: AbStore | null = o && isBandArray(o.gains) && isBandArray(o.qs)
      ? { gains: toGains(o.gains), qs: toQs(o.qs), types: eqAbTypes(o.types), slopes: eqAbSlopes(o.slopes), channels: eqAbChannels(o.channels) } : null;
    const slot: 'A' | 'B' = s.ab?.slot === 'B' ? 'B' : 'A';
    const nextPreamp = sanitizeEqPreampDb(s.preampDb);
    const nextShapes: Shapes = { types: toTypes(s.types), slopes: toSlopes(s.slopes), channels: toChannels(s.channels) };
    const nextSafe = sanitizeEqSafeStartDb(s.safeStartDb);
    const nextDesign = sanitizeEqDesign(s.design);
    appliedRef.current = JSON.stringify({ gains, qs, power: nextPower, preampDb: nextPreamp, safeStartDb: nextSafe, design: nextDesign, ab: { slot, other }, ...nextShapes });
    designRef.current = nextDesign;
    setDesign(nextDesign);
    safeStartRef.current = nextSafe;
    setSafeStartDb(nextSafe);
    shapesRef.current = nextShapes;
    setShapes(nextShapes);
    setGainValues(gains);
    setQValues(qs);
    setPower(nextPower);
    setPreampDb(nextPreamp);
    setAbSlot(slot);
    setAbOther(other);
    if (nextPower) lastGainsRef.current = gains;
    pushEq(gains, qs, nextPower ? nextPreamp : 0, nextPower ? nextShapes : BYPASS_SHAPES);
  });

  // Persistenz speichern.
  useEffect(() => {
    const json = JSON.stringify({ gains: gainValues, qs: qValues, power, preampDb, safeStartDb, design, ab: { slot: abSlot, other: abOther }, ...shapes });
    if (json === appliedRef.current) return;
    appliedRef.current = null;
    // Beständige Plugins: Stand an die Session (der nächste Halter startet damit).
    // TODO 2.4 C1: Vergleichs-Pegel/Delta-Solo gehören nie in die Settings.
    writePluginSettings('eq', eqSessionSettings({
      gains: gainValues, qs: qValues, power, preampDb, safeStartDb, ab: { slot: abSlot, other: abOther }, types: shapes.types, slopes: shapes.slopes, channels: shapes.channels, design,
    }));
  }, [gainValues, qValues, power, preampDb, safeStartDb, design, abSlot, abOther, shapes]);

  // TODO 2.4 C1: pegelgleicher A/B (Lautheitsausgleich aus LUFS-S) und Delta-Solo.
  // Nur Halter, nur lokaler Monitor, flüchtig (kein Settings-Feld, kein Vorpegel).
  const [levelMatch, setLevelMatch] = useState(false);
  const [deltaSolo, setDeltaSolo] = useState(false);
  const [compareGainDb, setCompareGainDb] = useState(0);
  const levelMatchRef = useRef(new EqLevelMatch());
  const compareActive = isHolder && power && (levelMatch || deltaSolo);
  useEffect(() => {
    if (!compareActive) return undefined;
    const lm = levelMatchRef.current;
    let applied = 0;
    const compareWindow = new CompareWindow(500);
    const id = window.setInterval(() => {
      if (!levelMatch) return;
      const v = audioEngine.readMeterValues();
      if (!v || deltaSolo) return;
      const inWindow = compareWindow.push(applied);
      if (inWindow === null) return;
      lm.record(abSlot, v.lufsS, inWindow);
      const next = lm.gainFor(abSlot);
      if (Math.abs(next - applied) >= 0.5) {
        applied = next;
        setCompareGainDb(next);
        audioEngine.setEqCompare(next, deltaSolo);
      }
    }, 500);
    audioEngine.setEqCompare(levelMatch && !deltaSolo ? lm.gainFor(abSlot) : 0, deltaSolo);
    applied = levelMatch && !deltaSolo ? lm.gainFor(abSlot) : 0;
    setCompareGainDb(applied);
    return () => {
      window.clearInterval(id);
      // Vergleich endet: Monitor wieder exakt auf den gespeicherten Stand.
      audioEngine.setEqCompare(0, false);
      setCompareGainDb(0);
    };
  }, [compareActive, levelMatch, deltaSolo, abSlot]);
  useEffect(() => {
    if (!levelMatch) levelMatchRef.current.reset();
  }, [levelMatch]);

  const handleGainChange = (idx: number, gain: number) => {
    setGainValues((prev) => {
      const next = [...prev];
      next[idx] = gain;
      pushEq(next, qValues, power ? preampDb : 0);
      if (power) lastGainsRef.current = next;
      return next;
    });
  };

  const handleQChange = (idx: number, q: number) => {
    setQValues((prev) => {
      const next = [...prev];
      next[idx] = q;
      pushEq(gainValues, next, power ? preampDb : 0);
      return next;
    });
  };

  /** TODO 2.4 C2: Typ bzw. Steilheit eines Bands setzen (nur Halter, EQ an). */
  const handleShapeChange = (idx: number, type: EqBandType, slope: number) => {
    if (!isHolder || !power) return;
    const next: Shapes = {
      types: shapesRef.current.types.map((t, i) => (i === idx ? type : t)),
      slopes: shapesRef.current.slopes.map((x, i) => (i === idx ? sanitizeEqSlope(slope) : x)),
      channels: shapesRef.current.channels,
    };
    shapesRef.current = next;
    setShapes(next);
    pushEq(gainValues, qValues, preampDb, next);
  };

  /** TODO 2.4 C3: Kanalmodus eines Bands setzen (nur Halter, EQ an). */
  const handleChannelChange = (idx: number, mode: EqChannelMode) => {
    if (!isHolder || !power) return;
    const next: Shapes = { ...shapesRef.current, channels: shapesRef.current.channels.map((c, i) => (i === idx ? mode : c)) };
    shapesRef.current = next;
    setShapes(next);
    pushEq(gainValues, qValues, preampDb, next);
  };

  const flatten = () => {
    const flat = BANDS.map(() => 0);
    const flatQ = DEFAULT_QS;
    setGainValues(flat);
    setQValues(flatQ);
    setPreampDb(0);
    safeStartRef.current = 0;
    setSafeStartDb(0);
    shapesRef.current = BYPASS_SHAPES;
    setShapes(BYPASS_SHAPES);
    lastGainsRef.current = flat;
    pushEq(flat, flatQ, 0, BYPASS_SHAPES);
  };

  const applyPreset = (key: string) => {
    const p = PRESETS[key];
    if (!p) return;
    setGainValues(p.gains);
    lastGainsRef.current = p.gains;
    pushEq(p.gains, qValues, preampDb);
    if (!power) setPower(true);
  };

  /**
   * TODO 2.4 C6: fremde Kurve (Datei/Messung) laden. Überschreitet sie +6 dB Spitze
   * oder 3 dB Pegelanstieg, startet sie abgesenkt (Sicherheitsstart, Session-State).
   */
  const importForeign = async (file: File | undefined) => {
    if (!file || !isHolder) return;
    let load;
    try { load = eqForeignLoad(JSON.parse(await file.text())); } catch { load = null; }
    if (!load) return;
    const nextShapes: Shapes = { types: load.types, slopes: load.slopes, channels: load.channels };
    safeStartRef.current = load.safeStartDb;
    setSafeStartDb(load.safeStartDb);
    shapesRef.current = nextShapes;
    setShapes(nextShapes);
    setGainValues(load.gains);
    setQValues(load.qs);
    setPreampDb(load.preampDb);
    lastGainsRef.current = load.gains;
    setPower(true);
    pushEq(load.gains, load.qs, load.preampDb, nextShapes);
  };

  /** TODO 2.4 C6: nur der Halter bestätigt; Absenkung rampt zurück auf 0 dB. */
  const confirmSafeStart = () => {
    if (!isHolder) return;
    safeStartRef.current = 0;
    setSafeStartDb(0);
    pushEq(gainValues, qValues, power ? preampDb : 0, power ? shapesRef.current : BYPASS_SHAPES);
  };

  /** TODO 2.4 C4: RBJ / Analog-genau (matched) umschalten – nur Halter (Delegation schreibt über die Session). */
  const selectDesign = (next: EqDesign) => {
    if (!isHolder || next === designRef.current) return;
    designRef.current = next;
    setDesign(next);
    pushEq(gainValues, qValues, power ? preampDb : 0, power ? shapesRef.current : BYPASS_SHAPES);
  };

  const togglePower = () => {
    if (power) {
      // Bypass: flach an die Engine senden, Zustand merken.
      const flat = BANDS.map(() => 0);
      setGainValues(flat);
      pushEq(flat, qValues, 0, BYPASS_SHAPES);
      setPower(false);
    } else {
      const restore = lastGainsRef.current;
      setGainValues(restore);
      pushEq(restore, qValues, preampDb);
      setPower(true);
    }
  };

  /** A/B: aktuellen Stand parken, anderen Slot laden (erster Wechsel = Kopie). */
  const switchAb = (slot: 'A' | 'B') => {
    if (slot === abSlot || !power || !isHolder) return;
    // TODO 2.4 C2 Rest: Typ und Steilheit wandern mit Gains/Q in den Slot.
    const { park, load } = swapEqAbSlots({ gains: gainValues, qs: qValues, ...shapesRef.current }, abOther);
    const nextShapes: Shapes = { types: load.types, slopes: load.slopes, channels: load.channels };
    setAbOther(park);
    setAbSlot(slot);
    setGainValues(load.gains);
    setQValues(load.qs);
    shapesRef.current = nextShapes;
    setShapes(nextShapes);
    lastGainsRef.current = load.gains;
    pushEq(load.gains, load.qs, preampDb, nextShapes);
  };

  // Kurve (shared/eqMath, wie Engine) nur bei Änderung neu berechnen.
  const curve = useMemo(() => {
    const curveShapes = { ...shapes, design };
    const pts = eqTerminalCurveDb(gainValues, qValues, preampDb, CURVE_FREQS, undefined, curveShapes);
    const bandDb = eqTerminalCurveDb(gainValues, qValues, preampDb, BAND_FREQS, undefined, curveShapes);
    return { pts, bandDb };
  }, [gainValues, qValues, preampDb, shapes, design]);

  // TODO 2.4 B3: Vorpegel-Empfehlung (größte Anhebung der Kette + Reserve).
  const preampHint = useMemo(() => eqTerminalPreampSuggestion(gainValues, qValues, undefined, { ...shapes, design }), [gainValues, qValues, shapes, design]);
  const applyPreamp = (db: number) => {
    if (lockedByOther || !power) return;
    const next = sanitizeEqPreampDb(db);
    setPreampDb(next);
    pushEq(gainValues, qValues, next);
  };

  // Zeichenstand für die rAF-Schleife (Refs, damit die Schleife nicht neu startet).
  const drawRef = useRef({ curve, power, sel });
  useEffect(() => { drawRef.current = { curve, power, sel }; }, [curve, power, sel]);

  // Analyzer + Kurve + Bandpunkte zeichnen (~30 fps, nur sichtbar).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const color = getComputedStyle(canvas).getPropertyValue('--c').trim() || '#2dd4bf';
    const w = CV_W;
    const h = CV_H;
    let analyser: AnalyserNode | null = null;
    let bins: Uint8Array<ArrayBuffer> | null = null;
    let lastTap = -Infinity;
    let last = 0;
    let raf = 0;

    const stroke = ctx.createLinearGradient(0, 0, w, 0);
    for (let i = 0; i < BAND_COUNT; i += 2) stroke.addColorStop(xOf(BANDS[i].freq) / w, `hsl(${bandHue(i)} 90% 62%)`);
    stroke.addColorStop(1, `hsl(${bandHue(BAND_COUNT - 1)} 90% 62%)`);

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (now - last < 33 || !canvas.offsetWidth) return;
      last = now;
      const { curve: cv, power: on, sel: s } = drawRef.current;

      ctx.fillStyle = '#040912';
      ctx.fillRect(0, 0, w, h);

      // Raster
      ctx.lineWidth = 1;
      for (let db = -12; db <= 12; db += 6) {
        ctx.strokeStyle = db === 0 ? '#1d3360' : '#0f1d3a';
        ctx.beginPath(); ctx.moveTo(0, yOf(db)); ctx.lineTo(w, yOf(db)); ctx.stroke();
      }
      ctx.fillStyle = '#445a82';
      ctx.font = '10px monospace';
      ctx.textAlign = 'center';
      GRID_FREQS.forEach((f) => {
        const x = xOf(f);
        ctx.strokeStyle = '#0f1d3a';
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, x, h - 3);
      });

      // Analyzer (Fan-out-Tap am Ausgang; ohne Wiedergabe kein Tap).
      if (!analyser && now - lastTap > 2000) {
        lastTap = now;
        analyser = audioEngine.createVisualAnalyser(2048);
        if (analyser) bins = new Uint8Array(analyser.frequencyBinCount);
      }
      if (analyser && bins) {
        analyser.getByteFrequencyData(bins);
        const binHz = analyser.context.sampleRate / analyser.fftSize;
        ctx.beginPath();
        ctx.moveTo(0, h);
        for (let px = 0; px <= w; px += CURVE_STEP) {
          const bin = Math.min(bins.length - 1, Math.max(1, Math.round(fOf(px) / binHz)));
          ctx.lineTo(px, h - (bins[bin] / 255) * h * 0.92);
        }
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fillStyle = 'rgba(110,150,255,0.16)';
        ctx.fill();
      }

      if (!on) {
        ctx.strokeStyle = '#24406f';
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
        return;
      }

      // Kurve + Fläche
      ctx.beginPath();
      cv.pts.forEach((db, k) => { const x = k * CURVE_STEP; const y = yOf(db); if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
      ctx.save();
      ctx.lineTo(w, h / 2); ctx.lineTo(0, h / 2); ctx.closePath();
      ctx.globalAlpha = 0.18;
      ctx.fillStyle = color;
      ctx.fill();
      ctx.restore();
      ctx.beginPath();
      cv.pts.forEach((db, k) => { const x = k * CURVE_STEP; const y = yOf(db); if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2.5;
      ctx.shadowColor = color;
      ctx.shadowBlur = 8;
      ctx.stroke();
      ctx.shadowBlur = 0;

      // Bandpunkte
      BANDS.forEach((b, i) => {
        const x = xOf(b.freq);
        const y = yOf(cv.bandDb[i]);
        ctx.beginPath();
        ctx.arc(x, y, i === s ? 6 : 3, 0, Math.PI * 2);
        ctx.fillStyle = `hsl(${bandHue(i)} 90% 62%)`;
        ctx.fill();
        if (i === s) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.stroke(); }
      });
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      if (analyser) audioEngine.disconnectVisualAnalyser(analyser);
    };
  }, []);

  /** Kurve anfassen: nächstes Band wählen, Gain per Höhe setzen. */
  const canvasAt = (e: React.PointerEvent<HTMLCanvasElement>, pick: boolean) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * CV_W;
    const y = ((e.clientY - r.top) / r.height) * CV_H;
    const idx = pick ? nearestBand(fOf(x)) : sel;
    if (pick) setSel(idx);
    if (lockedByOther || !power) return;
    handleGainChange(idx, clamp(round01(((CV_H / 2 - y) / (CV_H / 2)) * DB_RANGE), -12, 12));
  };

  const activeBandGain = useMemo(() => {
    const max = Math.max(...gainValues.map((g) => Math.abs(g)));
    return max.toFixed(1);
  }, [gainValues]);

  const band = BANDS[sel];
  const faderOff = lockedByOther || !power;
  const selType = shapes.types[sel];
  const selSlope = shapes.slopes[sel];
  const selChannel = shapes.channels[sel];
  const shapeOff = !isHolder || !power;

  return (
    <div className="am-rackrow am-eq" style={lockedByOther ? { opacity: 0.5, filter: 'grayscale(1)' } : undefined}>
      {overridden && (
        <p className="am-hint" role="status" data-testid="eq-overridden" style={{ flex: '1 1 100%', margin: 0, color: 'var(--warn)' }}>
          Umgangen: In masterMONK ist der 15-Band-EQ an und hat Vorrang. Einstellungen hier bleiben gespeichert und wirken wieder, sobald er aus ist.
        </p>
      )}
      <AmCard title="Preset" style={{ width: 170 }}>
        <select className="am-sel" aria-label="EQ-Preset" value="" disabled={lockedByOther}
          onChange={(e) => applyPreset(e.target.value)}>
          <option value="">Preset laden …</option>
          {Object.entries(PRESETS).map(([key, p]) => <option key={key} value={key}>{p.label}</option>)}
        </select>
        <div className="am-eqrow">
          <AmSeg label="A/B-Vergleich" value={abSlot} options={[['A', 'A'], ['B', 'B']] as const}
            onChange={switchAb} disabled={lockedByOther || !power} />
          <button type="button" className={`am-btn${levelMatch ? ' am-on' : ''}`} aria-pressed={levelMatch}
            onClick={() => setLevelMatch((v) => !v)} disabled={!isHolder || !power}
            title="Pegelgleicher A/B: B wird per LUFS-S auf die Lautheit von A gezogen (nur lokaler Monitor, ±12 dB)">
            LVL{levelMatch && compareGainDb !== 0 ? ` ${compareGainDb > 0 ? '+' : ''}${compareGainDb.toFixed(1)}` : ''}
          </button>
          <button type="button" className={`am-btn${deltaSolo ? ' am-on' : ''}`} aria-pressed={deltaSolo}
            onClick={() => setDeltaSolo((v) => !v)} disabled={!isHolder || !power}
            title="Delta-Solo: nur die Änderung durch den EQ hören (nass − trocken, nur lokaler Monitor)">Δ</button>
          <button type="button" className="am-btn am-eqflat" onClick={flatten} disabled={lockedByOther} title="Alle Bänder auf 0 dB / Q 1">FLAT</button>
        </div>
        <label className="am-btn" title="Fremde Kurve (Preset/Messung, JSON mit 10 Gains) laden – mit Sicherheitsstart (nur Halter)">
          Import
          <input type="file" accept="application/json,.json" hidden disabled={!isHolder}
            onChange={(e) => { void importForeign(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
        {safeStartDb < 0 && (
          <div className="am-eqrow" role="alert">
            <span className="am-hint am-mono">Sicherheitsstart: {safeStartDb.toFixed(1)} dB, bitte bestätigen</span>
            <button type="button" className="am-btn" onClick={confirmSafeStart} disabled={!isHolder}
              title="Absenkung aufheben (nur Halter)">bestätigen</button>
          </div>
        )}
        <AmSeg label="Glocken-Entwurf" value={design} options={[['rbj', 'RBJ'], ['matched', 'Analog-genau']] as const}
          onChange={selectDesign} disabled={!isHolder} />
        <AmToggle on={power} onClick={togglePower} disabled={lockedByOther} ariaLabel={power ? 'EQ deaktivieren' : 'EQ aktivieren'}>
          {power ? 'EQ AN' : 'BYPASS'}
        </AmToggle>
        <span className="am-hint am-mono">{power ? `Peak ${activeBandGain} dB` : 'BYPASS'}</span>
      </AmCard>

      <AmCard title="Frequenzgang · 20 Hz – 20 kHz" style={{ flex: 1, minWidth: 'min(460px, 100%)' }}
        right={<span className="am-vb">±18 dB</span>}>
        <canvas
          ref={canvasRef}
          width={CV_W}
          height={CV_H}
          className="am-cv am-eqcv"
          aria-label="EQ-Kurve: Band antippen und ziehen"
          onPointerDown={(e) => {
            e.preventDefault();
            e.currentTarget.setPointerCapture?.(e.pointerId);
            canvasDrag.current = true;
            canvasAt(e, true);
          }}
          onPointerMove={(e) => { if (canvasDrag.current) canvasAt(e, false); }}
          onPointerUp={() => { canvasDrag.current = false; }}
          onPointerCancel={() => { canvasDrag.current = false; }}
        />
        <div className="am-eqbank" role="group" aria-label={`${BAND_COUNT} Band-Fader`}>
          {BANDS.map((b, idx) => (
            <VFader key={idx} label={b.label} hue={bandHue(idx)} value={gainValues[idx]} selected={idx === sel} onSelect={() => setSel(idx)}
              onChange={(v) => handleGainChange(idx, v)} disabled={faderOff} />
          ))}
        </div>
        <span className="am-hint">Kurve ziehen · Fader: Mausrad/Pfeile · Doppelklick = 0</span>
      </AmCard>

      <AmCard title="Band" style={{ width: 180 }} right={<span className="am-vb">{sel + 1}/{BAND_COUNT}</span>}>
        <div className="am-eqband">
          <b className="am-mono" style={{ color: `hsl(${bandHue(sel)} 90% 66%)` }}>{band.label}</b>
          <span className="am-lbl">{BAND_TYPE_LABEL[selType]}{selType === 'highpass' || selType === 'lowpass' ? ` ${selSlope} dB/Okt.` : ''}</span>
        </div>
        <div className="am-eqrow">
          <select className="am-sel" aria-label="Filtertyp des Bands" value={selType} disabled={shapeOff}
            title="Filtertyp (nur Halter)" onChange={(e) => {
              if (isEqBandType(e.target.value)) handleShapeChange(sel, e.target.value, selSlope);
            }}>
            {EQ_BAND_TYPES.map((t) => <option key={t} value={t}>{BAND_TYPE_LABEL[t]}</option>)}
          </select>
          {(selType === 'highpass' || selType === 'lowpass') && (
            <select className="am-sel" aria-label="Steilheit" value={selSlope} disabled={shapeOff}
              title="Steilheit des Cuts (Biquad-Kaskade, nur Halter)"
              onChange={(e) => handleShapeChange(sel, selType, Number(e.target.value))}>
              {EQ_CUT_SLOPES.map((x) => <option key={x} value={x}>{x} dB/Okt.</option>)}
            </select>
          )}
        </div>
        <div className="am-eqrow am-eqch" role="group" aria-label="Kanalmodus des Bands">
          {EQ_CHANNEL_MODES.map((m) => (
            <button key={m} type="button" className={`am-btn${selChannel === m ? ' am-on' : ''}`} aria-pressed={selChannel === m}
              disabled={shapeOff} title={`${CHANNEL_TITLE[m]} (nur Halter)`} onClick={() => handleChannelChange(sel, m)}>
              {CHANNEL_LABEL[m]}
            </button>
          ))}
        </div>
        <div className="am-knobs">
          <AmKnob value={gainValues[sel]} min={-12} max={12} def={0} unit="db" label="Gain dB"
            title={eqTypeUsesGain(selType) ? 'Band-Gain' : 'Band-Gain (bei diesem Typ ohne Wirkung)'} disabled={faderOff}
            onChange={(v) => handleGainChange(sel, clamp(round01(v), -12, 12))} />
          <AmKnob value={qValues[sel]} min={0.1} max={6} def={1} log unit="raw" display={qValues[sel].toFixed(1)} label="Q" title="Band-Q" gold disabled={faderOff}
            onChange={(v) => handleQChange(sel, clamp(round01(v), 0.1, 6))} />
        </div>
        <div className="am-eqrow" aria-label="Vorpegel">
          <span className="am-lbl am-mono" title="Vorpegel vor den Bändern">Pre {preampDb.toFixed(1)} dB</span>
          <span className="am-hint am-mono" title={`Größte Anhebung der Kette: ${preampHint.maxGainDb.toFixed(1)} dB`}>
            Empf. {preampHint.preampDb.toFixed(1)} dB
          </span>
          <button type="button" className="am-btn" onClick={() => applyPreamp(preampHint.preampDb)}
            disabled={faderOff || preampHint.preampDb === preampDb}
            title="Empfohlenen Vorpegel übernehmen (gegen Übersteuerung)">übernehmen</button>
        </div>
      </AmCard>
    </div>
  );
});
