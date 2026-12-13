/**
 * audioMONASTRY · instrumentMONK – MIDI-Program-Change-Mapping (Plugin #9 / Task 2)
 * ================================================================================
 * Zentrale Zuordnung der 100 Instrumente (50 akustische Patches + 50 Synthese-
 * Presets) auf MIDI-Program-Nummern (0..127).
 *
 * Regeln:
 *  - Bereits vergebene, eindeutige `midiProgram`-Werte der Definitionen werden
 *    respektiert (deterministisch in Katalog-Reihenfolge).
 *  - Kollisionen und fehlende Werte werden auf die nächste freie Programmnummer
 *    gelegt. Dadurch ist die Tabelle vollständig eindeutig und reproduzierbar.
 *  - Keine UI darf diese Zuordnung selbst hart verdrahten; alle Module nutzen
 *    ausschließlich diese Tabelle.
 */
import { INSTRUMENT_CATALOG } from './catalog';
import type { InstrumentDefinition } from './types';

const MAX_MIDI_PROGRAM = 127;

/** Programmnummer (0..127) → Instrument-ID. */
const INSTRUMENT_PROGRAM_MAP: ReadonlyMap<number, number> = buildProgramMap();

function buildProgramMap(): Map<number, number> {
  const programToId = new Map<number, number>();
  const idToProgram = new Map<number, number>();

  // 1) Eindeutige, bereits vergebene midiProgram-Werte übernehmen.
  for (const def of INSTRUMENT_CATALOG) {
    const p = def.midiProgram;
    if (
      typeof p === 'number' &&
      Number.isInteger(p) &&
      p >= 0 &&
      p <= MAX_MIDI_PROGRAM &&
      !programToId.has(p)
    ) {
      programToId.set(p, def.id);
      idToProgram.set(def.id, p);
    }
  }

  // 2) Restliche Instrumente auf die nächste freie Programmnummer legen.
  let next = 0;
  for (const def of INSTRUMENT_CATALOG) {
    if (idToProgram.has(def.id)) continue;
    while (programToId.has(next)) next++;
    programToId.set(next, def.id);
    idToProgram.set(def.id, next);
    next++;
  }

  return programToId;
}

/** Liefert das Instrument zu einer MIDI-Programmnummer (oder `undefined`). */
export function getInstrumentByProgram(program: number): InstrumentDefinition | undefined {
  const id = INSTRUMENT_PROGRAM_MAP.get(program);
  if (id === undefined) return undefined;
  return INSTRUMENT_CATALOG.find((def) => def.id === id);
}

