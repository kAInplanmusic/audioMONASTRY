/**
 * audioMONASTRY · AudioContext-Factory (Plattform-Kapsel)
 * ========================================================
 * Erzeugt Analyse-/Diagnose-AudioContexts, ohne dass Analyse-Module die
 * Plattform-API direkt anfassen (Interface-Boundary-Regel 1.1 / IAudioBackend).
 */

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

export interface AudioContextSettings {
  /** 'interactive' | 'balanced' | 'playback' oder Zahl (Sekunden). */
  latencyHint?: AudioContextLatencyCategory | number;
  sampleRate?: number;
}

/** Reine Options-Auflösung für Tests (serverlos). */
export function resolveAudioContextOptions(settings: AudioContextSettings = {}): AudioContextOptions {
  const options: AudioContextOptions = {};
  if (settings.latencyHint !== undefined) options.latencyHint = settings.latencyHint;
  if (Number.isFinite(settings.sampleRate) && (settings.sampleRate as number) > 0) {
    options.sampleRate = settings.sampleRate;
  }
  return options;
}

function getAudioContextCtor(): AudioContextCtor | null {
  const win = (typeof window !== 'undefined' ? window : globalThis) as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return win.AudioContext ?? win.webkitAudioContext ?? null;
}

/** Erzeugt einen AudioContext mit den gespeicherten AudioSettings (P2-1/P1-3). */
function createConfiguredAudioContext(settings: AudioContextSettings = {}): AudioContext | null {
  const Ctor = getAudioContextCtor();
  if (!Ctor) return null;
  try {
    return new Ctor(resolveAudioContextOptions(settings));
  } catch {
    // Fallback: Browser akzeptiert Optionen nicht (z. B. sampleRate 96k)
    try {
      return new Ctor();
    } catch {
      return null;
    }
  }
}

/** Erzeugt einen frischen AudioContext (z. B. zum Offline-Dekodieren). */
export function createAnalysisAudioContext(): AudioContext | null {
  return createConfiguredAudioContext({ latencyHint: 'playback' });
}


/** Strict PA context: a rejected Main rate must never silently select another rate. */
export function createMainOutputAudioContext(sampleRate: number): AudioContext {
  const Ctor = getAudioContextCtor();
  if (!Ctor) throw new Error('Audio output is unavailable');
  const context = new Ctor({ sampleRate, latencyHint: 'playback' });
  if (context.sampleRate !== sampleRate) { void context.close(); throw new Error('Main output sample rate rejected'); }
  return context;
}

/** Decoder in der Main-Rate: `decodeAudioData` rechnet sonst jedes Paket einzeln um (hörbare Nähte). */
export function createMainDecoder(sampleRate: number): Pick<BaseAudioContext, 'decodeAudioData'> {
  return new OfflineAudioContext(2, 1, sampleRate);
}

/** Kontext in der Abtastrate des Geräts, zum Mithören (Analyse) und als PA-Ausgang mit eigener Umrechnung. Wirft, wenn der Browser keinen anbietet. */
export function createDeviceRateContext(): AudioContext {
  const Ctor = getAudioContextCtor();
  if (!Ctor) throw new Error('Kein AudioContext in diesem Browser');
  return new Ctor();
}
