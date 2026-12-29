/**
 * Testton direkt auf das gewählte Ausgabegerät (Einstellungen). Er umgeht Pult, Main und
 * Monitor-Auswahl: nur der eigene Kopfhörer bzw. die eigene Soundkarte klingt, sonst ändert sich nichts.
 */
const RAMP_S = 0.02;

export function startDeviceTestTone(ctx: AudioContext, freq = 440, amplitude = 0.2): () => void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0, ctx.currentTime);
  gain.gain.linearRampToValueAtTime(amplitude, ctx.currentTime + RAMP_S);
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  let running = true;
  return () => {
    if (!running) return;
    running = false;
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(amplitude, now);
    gain.gain.linearRampToValueAtTime(0, now + RAMP_S);
    osc.onended = () => gain.disconnect();
    osc.stop(now + RAMP_S);
  };
}
