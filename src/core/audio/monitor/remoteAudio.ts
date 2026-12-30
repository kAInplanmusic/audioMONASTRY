/** Ton einer WebRTC-Verbindung auf dem Kopfhörer dieses Geräts, mit eigenem Pegel. */
export interface RemoteAudio {
  /** Vor dem Hörpegel: für Mitschnitt und Mithörer. */
  readonly source: AudioNode;
  setGain(gain: number): void;
  close(): void;
}

export function openRemoteAudio(ctx: AudioContext, stream: MediaStream, gainValue: number): RemoteAudio | null {
  if (typeof ctx.createMediaStreamSource !== 'function') return null;
  const audioOnly = new MediaStream(stream.getAudioTracks());
  const source = ctx.createMediaStreamSource(audioOnly), gain = ctx.createGain();
  gain.gain.value = gainValue;
  source.connect(gain); gain.connect(ctx.destination);
  // Chromium dekodiert RTP nur über ein Medienelement; hörbar ist allein der Weg oben.
  let playback: HTMLAudioElement | null = null;
  if (typeof document !== 'undefined') {
    playback = document.createElement('audio'); playback.muted = true; playback.srcObject = audioOnly;
    void playback.play().catch(() => {});
  }
  return {
    source,
    setGain: (value) => { gain.gain.value = value; },
    close: () => {
      try { source.disconnect(); gain.disconnect(); } catch { /* Kontext geschlossen */ }
      if (playback) { playback.pause(); playback.srcObject = null; }
    },
  };
}
