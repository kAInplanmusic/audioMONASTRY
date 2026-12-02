import React, { createContext, useContext, useRef, useState } from 'react';
import * as Tone from '../core/audio/compat/nativeAudioKit';

// Define the shape of the context value
interface AudioContextType {
    startAudio: () => Promise<void>;
    audioContext: globalThis.AudioContext | null;
}

const AudioContext = createContext<AudioContextType | null>(null);

/**
 * Worklet-Module laden. Die Implementierung liegt in
 * `src/core/audio/worklets/loadAudioWorklets.ts` (Single-Flight), damit auch
 * `audioEngine.init()` darauf warten kann - vorher baute der Graph seine Knoten
 * parallel zum Laden und fuenf DSP-Knoten fielen auf Pass-through zurueck
 * (Befund 2026-09-18, gemessen im Produktions-Build).
 */
const loadAllAudioWorklets = async () => {
    const { ensureAudioWorkletsLoaded } = await import('../core/audio/worklets/loadAudioWorklets');
    const ctx = Tone.context.rawContext as unknown as { audioWorklet?: { addModule: (u: string) => Promise<unknown> } };
    const result = await ensureAudioWorkletsLoaded({ ctx });
    if (result.fallback.length > 0) {
        console.warn('[worklets] Prozessoren mit Dummy-Fallback:', result.fallback.join(', '));
    }
};

/**
 * Audio-Start im Studio-Browser: AudioContext, Worklets, Transport.
 *
 * AUDIT-2026-12-02: Hier lag frueher ein zweiter Master-Empfaenger
 * (RTCPeerConnection mit fest eingetragenen STUN-Servern Dritter, Legacy-
 * `/offer`-/WebTransport-Signaling und ein CRDT-Uhr-DataChannel). Er war nur
 * unter `/master-out` aktiv - dort bindet `main.tsx` diesen Provider aber gar
 * nicht ein (MasterOutPage). Seit R9 nimmt `/master-out` ausserdem keine
 * RTC-Audiospur mehr an (WS+FLAC/PCM). Der Pfad war damit tot und umging die
 * zentrale ICE-Konfiguration (`/api/webrtc-config`); er ist entfernt.
 */
export const AudioProvider = ({ children }: { children: React.ReactNode }) => {
    const isInitialized = useRef(false);
    const [audioContext, setAudioContext] = useState<globalThis.AudioContext | null>(null);

    const startAudio = async () => {
        if (isInitialized.current) return;
        await Tone.start();
        setAudioContext(Tone.context.rawContext as globalThis.AudioContext);

        // Load all necessary Worklets
        await loadAllAudioWorklets();

        // Core Timing System
        Tone.Transport.bpm.value = 120;
        Tone.Transport.start();

        isInitialized.current = true;
    };

    return (
        <AudioContext.Provider value={{ startAudio, audioContext }}>
            {children}
        </AudioContext.Provider>
    );
};

export const useAudio = () => {
    const context = useContext(AudioContext);
    if (!context) throw new Error("useAudio must be used within AudioProvider");
    return context;
};
