import React, { useEffect, useMemo, useRef } from 'react';
import { useMusicCatalog } from '../../data/musicCatalog';
import { useSamples } from '../../context/SampleContext';
import { TEXTURES } from '../../core/instrument/synti/textures';
import type { SampleRef, SyntiParam } from '../../core/instrument/synti/patch';
import { audioEngine } from '../../utils/audioEngine';
import { AmKnob } from '../am/amUi';

/** Vier gültige Ziffern reichen und halten den Session-Stand klein. */
const compact = (v: number): number => Number(v.toPrecision(4));

/** Regler aus der Parameterliste (`patch.ts`). */
export function ParamKnob<K extends string>({ p, value, onChange, size = 's', label }: {
  p: SyntiParam<K>; value: number; onChange: (key: K, value: number) => void; size?: 's' | 'xs' | ''; label?: string;
}) {
  const display = p.unit === 'raw' ? `${value.toFixed(value < 1 ? 2 : 1)} Hz` : undefined;
  return (
    <AmKnob size={size} value={value} min={p.min} max={p.max} def={p.def} log={p.log}
      unit={p.unit} display={display}
      label={label ?? p.label} title={p.title} onChange={(v) => onChange(p.key, p.int ? Math.round(v) : compact(v))} />
  );
}

/** Auswahl für Zahlen mit festen Namen (Filterart, Wellenform …). */
export function NamedSelect({ label, names, value, onChange }: { label: string; names: readonly string[]; value: number; onChange: (v: number) => void }) {
  return (
    <select className="am-sel" aria-label={label} title={label} value={value} onChange={(e) => onChange(Number(e.target.value))}>
      {names.map((n, i) => <option key={n} value={i}>{n}</option>)}
    </select>
  );
}

/** Klang für Schicht oder Pad: eingebaute Texturen, eigene Bibliothek, Musik. */
export function SoundPicker({ label, value, onPick, textures = false, empty }: {
  label: string; value?: SampleRef; onPick: (ref: SampleRef & { id?: string }) => void; textures?: boolean; empty?: string;
}) {
  const { samples } = useSamples();
  const music = useMusicCatalog();
  // Schichten merken sich nur die Adresse: eine Aufnahme ist dort erst nach dem Hochladen wählbar.
  const own = useMemo(() => samples.filter((s) => s.url && !(textures && s.url.startsWith('blob:'))), [samples, textures]);
  // Die Bibliothek hat weit über tausend Einträge: nur neu aufbauen, wenn sie sich ändert.
  const options = useMemo(() => (
    <>
      {textures && <optgroup label="Texturen">{TEXTURES.map((t) => <option key={t.url} value={t.url}>{t.name}</option>)}</optgroup>}
      {own.length > 0 && <optgroup label="Bibliothek">{own.map((s) => <option key={s.id} value={s.url}>{s.name}</option>)}</optgroup>}
      {music.length > 0 && <optgroup label="Musik">{music.map((m) => <option key={m.url} value={m.url}>{m.name}</option>)}</optgroup>}
    </>
  ), [textures, own, music]);
  const known = value && (TEXTURES.some((t) => t.url === value.url) || own.some((s) => s.url === value.url) || music.some((m) => m.url === value.url));
  return (
    <select className="am-sel am-c-grow" aria-label={label} title={label} value={value?.url ?? ''}
      onChange={(e) => {
        const url = e.target.value;
        const hit = TEXTURES.find((t) => t.url === url) ?? own.find((s) => s.url === url) ?? music.find((m) => m.url === url);
        if (hit) onPick({ url, name: hit.name, ...('id' in hit && typeof hit.id === 'string' ? { id: hit.id } : {}) });
      }}>
      {empty && <option value="">{empty}</option>}
      {value && !known && <option value={value.url}>{value.name}</option>}
      {options}
    </select>
  );
}

const NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (note: number): string => `${NAMES[((note % 12) + 12) % 12]}${Math.floor(note / 12) - 1}`;

/** Eine Oktave zum Spielen: gedrückt halten = Note klingt, oben leise, unten laut. */
export function SyntiKeys({ base }: { base: number }) {
  const held = useRef(new Map<number, number>());
  const release = (id: number) => {
    const note = held.current.get(id);
    if (note === undefined) return;
    held.current.delete(id);
    audioEngine.synti.noteOff(note);
  };
  // Schließt das Fenster bei gehaltener Taste, endet die Note.
  useEffect(() => { const notes = held.current; return () => notes.forEach((note) => audioEngine.synti.noteOff(note)); }, []);
  return (
    <div className="am-c-keys" role="group" aria-label="Klaviatur">
      {Array.from({ length: 13 }, (_, i) => {
        const note = base + i, name = noteName(note);
        return (
          <button key={i} type="button" className={name.includes('#') ? 'am-c-black' : ''} aria-label={`Note ${name}`} title={`${name} spielen`}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture?.(e.pointerId);
              const r = e.currentTarget.getBoundingClientRect();
              const velocity = r.height > 0 ? Math.max(0.3, Math.min(1, 0.4 + ((e.clientY - r.top) / r.height) * 0.6)) : 0.8;
              held.current.set(e.pointerId, note);
              void audioEngine.synti.noteOn(note, velocity);
            }}
            onPointerUp={(e) => release(e.pointerId)}
            onPointerCancel={(e) => release(e.pointerId)}
            onLostPointerCapture={(e) => release(e.pointerId)}
            onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) void audioEngine.synti.noteOn(note, 0.8, 0.5); }}>
            {i % 12 === 0 ? name : ''}
          </button>
        );
      })}
    </div>
  );
}
