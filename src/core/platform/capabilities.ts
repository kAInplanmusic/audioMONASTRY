/**
 * Laufzeit-Fähigkeitsprüfung des Browsers (TODO K2, Browser-Testmatrix).
 *
 * Erkennt die für audioMONASTRY relevanten Abweichungen zwischen Chromium,
 * Firefox und WebKit und liefert je fehlender Funktion eine deutsche Meldung
 * mit konkreter Folge. Reine Abfrage der Globals – nichts wird gespeichert.
 */

export type CapabilityId =
  | 'audioWorklet'
  | 'sharedArrayBuffer'
  | 'webMidi'
  | 'setSinkId'
  | 'offscreenCanvas';

export interface CapabilityReport {
  audioWorklet: boolean;
  /** SharedArrayBuffer vorhanden UND Seite crossOriginIsolated. */
  sharedArrayBuffer: boolean;
  webMidi: boolean;
  setSinkId: boolean;
  offscreenCanvas: boolean;
}

export interface CapabilityNotice {
  id: CapabilityId;
  message: string;
}

/** Minimaler Ausschnitt von globalThis, der geprüft wird (für Tests mockbar). */
export interface CapabilityGlobals {
  AudioWorkletNode?: unknown;
  AudioContext?: { prototype?: object };
  SharedArrayBuffer?: unknown;
  crossOriginIsolated?: boolean;
  navigator?: { requestMIDIAccess?: unknown };
  HTMLMediaElement?: { prototype?: object };
  OffscreenCanvas?: unknown;
}

export function detectCapabilities(
  g: CapabilityGlobals = globalThis as unknown as CapabilityGlobals,
): CapabilityReport {
  const ctxProto = g.AudioContext?.prototype as Record<string, unknown> | undefined;
  const mediaProto = g.HTMLMediaElement?.prototype as Record<string, unknown> | undefined;
  const ctxHasSink = !!ctxProto && 'setSinkId' in ctxProto;
  const mediaHasSink = !!mediaProto && 'setSinkId' in mediaProto;
  return {
    audioWorklet: typeof g.AudioWorkletNode === 'function'
      && !!ctxProto && 'audioWorklet' in ctxProto,
    sharedArrayBuffer: typeof g.SharedArrayBuffer === 'function' && g.crossOriginIsolated === true,
    webMidi: typeof g.navigator?.requestMIDIAccess === 'function',
    setSinkId: ctxHasSink || mediaHasSink,
    offscreenCanvas: typeof g.OffscreenCanvas === 'function',
  };
}

const MESSAGES: Record<CapabilityId, string> = {
  audioWorklet:
    'Kein AudioWorklet in diesem Browser – Echtzeit-DSP und Plugin-Audio nicht nutzbar; aktuellen Chrome/Edge, Firefox oder Safari verwenden',
  sharedArrayBuffer:
    'Kein SharedArrayBuffer (Seite nicht crossOriginIsolated) – latenzarmer Audio-Ring fällt auf Nachrichten-Transport zurück, höhere Latenz',
  webMidi:
    'Kein WebMIDI in diesem Browser – MIDI-Controller nicht nutzbar; Chrome/Edge verwenden',
  setSinkId:
    'Keine Ausgabegerätewahl in diesem Browser – Monitor läuft nur über das Standard-Ausgabegerät; Chrome/Edge verwenden',
  offscreenCanvas:
    'Kein OffscreenCanvas in diesem Browser – Visualizer zeichnet im Haupt-Thread, mehr UI-Last',
};

const ORDER: CapabilityId[] = ['audioWorklet', 'sharedArrayBuffer', 'webMidi', 'setSinkId', 'offscreenCanvas'];

export function capabilityNotices(report: CapabilityReport): CapabilityNotice[] {
  return ORDER.filter((id) => !report[id]).map((id) => ({ id, message: MESSAGES[id] }));
}
