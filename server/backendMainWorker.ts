import { parentPort, workerData } from 'node:worker_threads';
import { BackendMainMixer } from './backendMainMixer';
import type { MainProcessorSnapshot } from './backendMainProcessors';
import { SettingsTimeline } from './backendMainSettingsTimeline';
import { DESK_LINES } from '../src/plugins/sourceChannels';
import { mainThreadCpu } from './backendMainCpu';
import { backendMainFrameServerMs, followBackendMainAnchor } from '../src/core/transport/backendMainProtocol';
import { BACKEND_MAIN_FADE_SAMPLES, backendMainBlockFrames, parseBackendMainBlockMs } from './backendMainBlock';
const port = parentPort!;
const audit = process.env.BACKEND_MAIN_AUDIT === '1';
// Schon der erste Block rechnet mit den Session-Einstellungen: mit dem Default liefe der Limiter an und bliebe als Verzögerung im Weg.
const settings = new SettingsTimeline(workerData.sampleRate, workerData.snapshot ?? {});
let snapshot: MainProcessorSnapshot = {};
/** Leitungen des Pults: ihr Vorlauf bestimmt, wann eine Einstellung zum Ton passt. */
const DESK_AUDIO: ReadonlySet<string> = new Set([...DESK_LINES, 'drop']);
const streamIds = new Map<string,string>();
/** TODO 3.5: kleinster Vorlauf-Rest (Frames) je Spur bei Ankunft im Mixer seit dem letzten Block. */
const leadMin = new Map<string, number>();
const mixer: BackendMainMixer = new BackendMainMixer(workerData.sampleRate, () => (snapshot = settings.at(mixer.frame, frames)), { fadeSamples: BACKEND_MAIN_FADE_SAMPLES, reuseOutput: true });
const blockMs = parseBackendMainBlockMs(workerData.blockMs);
const frames = backendMainBlockFrames(mixer.sampleRate, blockMs);
const origin = process.hrtime.bigint();
// I1: Wanduhr-Anker zum selben Ursprung wie die Frame-Uhr (Frame 0 ↔ origin); Serverzeit = Date.now-Basis wie clock-pong,
// je Block sanft nachgeführt (NTP-Korrektur, Quarzdrift).
let originWallMs = Date.now();
let timer: ReturnType<typeof setTimeout>, stopped = false, pendingBytes = 0, blocks = 0;
const initialCpu = mainThreadCpu();
let lastCpuWall = 0;
const elapsed = () => Number(process.hrtime.bigint() - origin) / 1e6;
function schedule() {
  if (stopped) return;
  // Timer only wakes us; the next deadline derives from sample count and immutable origin.
  const nextDeadline = (mixer.frame + frames) / mixer.sampleRate * 1000;
  timer = setTimeout(wake, Math.max(0, nextDeadline - elapsed()));
}
function wake() {
  if (stopped) return;
  try {
    const due = Math.floor(elapsed() / blockMs) * frames;
    // One block per turn so incoming packets/control remain ordered while catching up.
    if (mixer.frame < due) {
      if (pendingBytes + frames * 6 > 2 * 1024 * 1024) throw new Error('Main output budget exhausted');
      const start = performance.now();
      const result = mixer.mix(frames);
      const renderMs = performance.now() - start;
      originWallMs = followBackendMainAnchor(originWallMs, Date.now(), elapsed(), blockMs);
      const pcm = new Uint8Array(result.pcm); // Copy into a dedicated transferable; the mixer reuses result.pcm next block.
      pendingBytes += pcm.byteLength;
      const lagMs = Math.max(0, elapsed() - mixer.frame / mixer.sampleRate * 1000);
      port.postMessage({ type: 'block', ...result, pcm: pcm.buffer, snapshot, sourceIds: mixer.processors.lastReport.sourceIds, streamIds:Object.fromEntries(streamIds), renderedFrames: mixer.frame, lagMs, renderMs, serverMs: backendMainFrameServerMs(originWallMs, result.startFrame, mixer.sampleRate), leadByTrack: Object.fromEntries(leadMin) }, [pcm.buffer]);
      leadMin.clear();
      if (audit && ++blocks % 5 === 0) console.log('R13-PROCESS ' + JSON.stringify({ wall: Date.now(), snapshot, report: mixer.processors.lastReport, renderMs, renderedFrames: mixer.frame, lagMs }));
    }
    if (elapsed() - lastCpuWall >= 1000) {
      lastCpuWall = elapsed();
      port.postMessage({ type: 'metrics', wall: Date.now(), elapsedMs: elapsed(), initialCpu, cpu: mainThreadCpu(), renderedFrames: mixer.frame, pendingBytes });
    }
    schedule();
  } catch (error) { port.postMessage({ type: 'fatal', error: String(error) }); stopped = true; port.close(); }
}
port.on('message', message => {
  try {
    switch (message.type) {
      case 'state': port.postMessage({ id: message.id, frame: mixer.frame }); break;
      case 'snapshot': settings.push(message.snapshot, mixer.frame); break;
      case 'remove': mixer.removeTrack(message.plugin); streamIds.delete(message.plugin); break;
      case 'revoke-source':
        mixer.removeTrack(message.plugin);
        streamIds.delete(message.plugin);
        mixer.processors.resetAfterSourceRevocation();
        port.postMessage({ id: message.id, frame: mixer.frame });
        break;
      case 'prune': mixer.pruneDrainedTracks(new Set(message.active)); break;
      case 'ack': pendingBytes = Math.max(0, pendingBytes - message.bytes); break;
      case 'enqueue': {
        const bytes = new Uint8Array(message.pcm);
        try { mixer.enqueue(message.plugin, message.sequence, message.frame, bytes, message.shift === 2 ? 2 : 0); streamIds.set(message.plugin,message.streamId);
          if (DESK_AUDIO.has(message.plugin)) settings.noteAudio(message.frame + bytes.byteLength / 6, mixer.frame);
          const lead = message.frame - mixer.frame, prev = leadMin.get(message.plugin);
          if (prev === undefined || lead < prev) leadMin.set(message.plugin, lead); }
        catch (error) {
          if (audit) console.log('R13-REJECT ' + JSON.stringify({plugin:message.plugin, sequence:message.sequence, inputFrame:message.frame, mixerFrame:mixer.frame, wall:Date.now(), error:String(error)}));
          throw error;
        }
        if (audit) {
          const buffer = Buffer.from(bytes.buffer); let energy = 0, nonzero = 0;
          for (let i = 0; i < buffer.length; i += 3) { const value = buffer.readIntLE(i, 3); if (value) nonzero++; energy += (value / 8388608) ** 2; }
          if (nonzero) console.log('R10-ACCEPT ' + JSON.stringify({plugin:message.plugin, nonzero, energy, wall:Date.now()}));
        }
        port.postMessage({ id: message.id, frame: mixer.frame }); break;
      }
      // Explicit test control, never inferred from production ENV or input packets.
      case 'test-delay': clearTimeout(timer); timer = setTimeout(wake, Math.max(0,(mixer.frame+frames)/mixer.sampleRate*1000-elapsed())+message.ms); break;
      case 'test-crash': throw new Error('Requested worker crash');
      case 'close': stopped = true; clearTimeout(timer); port.close(); break;
      default: throw new Error('Unknown worker message');
    }
  } catch (error) {
    if (message.id !== undefined) port.postMessage({ id: message.id, error: String(error), frame: mixer.frame });
    else throw error;
  }
});
port.postMessage({ type: 'ready', frame: mixer.frame });
schedule();
