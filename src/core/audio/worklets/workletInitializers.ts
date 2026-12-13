/**
 * audioMONASTRY · Worklet-Init-Helfer
 * ===================================
 * Erzeugt die Clock-/Synth-/ItSynth-Worklet-Knoten inkl. Modul-Nachladen.
 * Die Verdrahtung in die AudioEngine (Kanalzug/Gain) bleibt in audioEngine.ts,
 * hier liegt nur die Node-Erzeugung.
 */

export async function createItSynthWorkletNode(_ctx: AudioContext | null): Promise<AudioWorkletNode | null> {
  // RT-AUDIT-P0-006: itSynth processor is now integrated directly into V2SinkEngine
  // No separate worklet initialization needed
  return null;
}
