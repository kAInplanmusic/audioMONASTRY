/**
 * audioMONASTRY · Monitor-Routing-Zustand (AUDIO-P1-002 · aus `audioEngine` ausgelagert)
 * ==================================================================================
 * Bündelt den kompletten Cue-/Monitor-Zustand und die Abhör-Policy:
 * Monitor-Pegel, Track-Cue-Matrix, Quelle (MAIN/MON/PLUGIN), DJ-PFL,
 * MAIN-Berechtigung/Freigaben. Nur die Senke (V2-Live-Sink), die
 * Initialisierung und die Monitor-Anzahl werden hereingereicht – kein
 * Engine-Zustand. `audioEngine` delegiert nur noch.
 */
import {
  defaultMonitorPlan,
  planMonitorRouting,
  type MonitorRoutingPlan,
  type MonitorSource,
  type MonitorUser,
} from '../core/audio/monitorRouting';
import type { V2LiveSink } from '../core/audio/backends/V2LiveSink';
import { BUS_TRACKS, type TrackType } from '../types';

export interface MonitorRoutingDeps {
  getSink(): V2LiveSink;
  ensureInitialized(): void;
  getCount(): number;
  onPlan?(plan: MonitorRoutingPlan): void;
}

/**
 * Standard-Cue-Matrix: jeder Monitor hört alle Spuren; MON2 (Producer) und
 * MON4 (Stem-Host) haben die dokumentierten Rollen-Voreinstellungen.
 */
export function createDefaultMonitorTrackGain(): Record<string, Record<string, number>> {
  const matrix: Record<string, Record<string, number>> = {};
  for (const mon of ['MON1', 'MON2', 'MON3', 'MON4']) {
    const gains: Record<string, number> = {};
    for (const track of BUS_TRACKS) gains[track] = 1;
    if (mon === 'MON2') { gains.channel2 = 0.5; gains.channel6 = 1.2; }
    if (mon === 'MON4') { gains.channel1 = 1.2; gains.channel8 = 1.2; }
    matrix[mon] = gains;
  }
  return matrix;
}

export class MonitorRoutingState {
  private plan: MonitorRoutingPlan = defaultMonitorPlan('MON1');
  /**
   * UI-2026-11-06-003: reine Routing-Policy (MAIN/MON/PLUGIN, 0/1-Gains) OHNE
   * lokalen Hörpegel. `plan` ist die veröffentlichte Fassung (Policy × Pegel).
   */
  private policy: MonitorRoutingPlan = defaultMonitorPlan('MON1');
  private request: { source: MonitorSource; mon: MonitorUser; track?: TrackType; tracks?: readonly TrackType[] } = { source: 'MAIN', mon: 'MON1' };
  private levels: Record<string, number> = { MON1: 1, MON2: 1, MON3: 1, MON4: 1 };
  private trackGain: Record<string, Record<string, number>> = createDefaultMonitorTrackGain();
  private pfl = new Set<TrackType>();
  private mainHolderActive = true;
  private released = new Set<TrackType>();
  /**
   * UI-2026-11-06-003: geräteeigener Kopfhörer-/Monitorpegel (0..1). Bleibt im
   * Objekt (nicht im Session-Plan) und wird bei jeder Planberechnung mitgegeben;
   * der V2-Monitor-Graph multipliziert ihn auf den lokalen MAIN-Abhörknoten.
   */
  private localGain = 1;
  private privateMain = false;
  /** Hörprobe: eine Leitung nur im eigenen Vorhör-Weg, unabhängig von der gewählten Quelle. */
  private preview: { track: TrackType; gain: number } | null = null;
  /** TODO G7: DJ-Cue auf eigenem Kopfhörergerät (nur Arbeitsspeicher, nur Mixer-Halter wirksam). */
  private cueDevice: { mix: number; gain: number } | null = null;

  constructor(private readonly deps: MonitorRoutingDeps) {}

  /** Gesamtpegel eines Monitors (0..1, 0 = stumm). */
  setMonitorGain(mon: MonitorUser, gain: number): void {
    const v = Number.isFinite(gain) ? Math.max(0, Math.min(1, gain)) : 0;
    this.levels[mon] = v;
    // P0-6: Läuft der lokale User gerade auf diesem Cue-Bus, wirkt der Pegel sofort.
    if (mon === this.plan.mon) this.applyPlan();
  }

  /**
   * UI-2026-11-06-003: lokaler Kopfhörer-/Monitorpegel (0..1).
   * Wirkt nur auf den EIGENEN Abhörweg (V2-Monitor-Gain); der Master-Stream und
   * die anderen User bleiben unverändert. Ungültige Werte (NaN/Inf) ändern
   * nichts – ein Regler-Ausrutscher darf nicht stumm schalten.
   */
  setLocalMonitorGain(gain: number): void {
    if (typeof gain !== 'number' || !Number.isFinite(gain)) return;
    this.localGain = Math.max(0, Math.min(1, gain));
    // Der Wunschwert steht sofort im Plan (Diagnose/UI), auch bevor der Sink
    // verbunden ist; gesendet wird nur an einen verbundenen Sink. Beim Verbinden
    // geht der Wert über `syncV2FromV1`/`applyPlan` mit (Init-Wert beim Start).
    this.plan = {
      ...this.policy,
      mainMonitorGain: this.policy.mainMonitorGain * this.localGain,
      cueGain: this.policy.cueGain * this.localGain,
      localMonitorGain: this.localGain,
    };
    if (this.deps.getSink().isConnected) this.applyPlan();
    else this.deps.onPlan?.(this.plan);
  }

  /** Aktueller lokaler Monitorpegel (0..1). */
  getLocalMonitorGain(): number {
    return this.localGain;
  }

  /** Individueller Spur-Pegel (0..2) eines Tracks in einem Monitor-Cue. */
  setMonitorTrackGain(mon: MonitorUser, track: TrackType, gain: number): void {
    const v = Number.isFinite(gain) ? Math.max(0, Math.min(2, gain)) : 0;
    if (this.trackGain[mon]) this.trackGain[mon][track] = v;
    // P0-6: Rollen-/Cue-Änderungen des eigenen Busses sofort hörbar machen.
    if (mon === this.plan.mon) this.applyPlan();
  }

  getMonitorTrackGain(mon: MonitorUser): Record<TrackType, number> {
    return this.trackGain[mon] ?? ({} as Record<TrackType, number>);
  }

  getMonitorConfig(): { count: number; gains: Record<string, number>; tracks: Record<string, Record<string, number>> } {
    return {
      count: this.deps.getCount(),
      gains: { ...this.levels },
      tracks: Object.fromEntries(Object.entries(this.trackGain)),
    };
  }

  getMonitorSource(): MonitorSource {
    return this.plan.source;
  }

  getMonitorRouting(): MonitorRoutingPlan & { wired: boolean; nodeGains: { main: number; cue: number; privateMain?: number } } {
    return {
      ...this.plan,
      cueTracks: { ...this.plan.cueTracks },
      wired: this.deps.getSink().isConnected,
      nodeGains: { main: this.mainHolderActive ? this.plan.mainMonitorGain : 0, cue: this.plan.cueGain, ...(this.privateMain ? { privateMain: this.plan.mainMonitorGain } : {}) },
    };
  }

  /**
   * Wählt die Monitor-Quelle des lokalen Users (MAIN/MON/PLUGIN). Der MAIN-Bus
   * inkl. Master-Stream bleibt unverändert; umgeschaltet wird nur der lokale
   * Abhörweg.
   */
  setMonitorSource(mode: MonitorSource, mon: MonitorUser = 'MON1', track?: TrackType | readonly TrackType[]): void {
    this.deps.ensureInitialized();
    this.request = { source: mode, mon, track: typeof track === 'string' ? track : undefined, tracks: Array.isArray(track) ? track : undefined };
    this.applyPlan();
  }

  /** DJ-PFL: Kanal-Vorhören pre-fader auf dem lokalen Cue-Bus. */
  setChannelPfl(track: TrackType, active: boolean): void {
    if (!this.mainHolderActive) return;
    this.deps.ensureInitialized();
    if (active) this.pfl.add(track);
    else this.pfl.delete(track);
    this.applyPlan();
  }

  /** Hörprobe auf diesem Gerät ein- oder ausschalten; der Main bleibt unberührt. */
  setPreview(track: TrackType | null, gain = 1): void {
    if (!track && !this.preview) return;
    this.preview = track ? { track, gain: Math.max(0, Math.min(1, gain)) } : null;
    this.applyPlan();
  }

  getPflTracks(): TrackType[] {
    return [...this.pfl];
  }

  setMainHolderActive(active: boolean): void {
    if (active === this.mainHolderActive) return;
    this.mainHolderActive = active;
    if (!active) this.pfl.clear();
    this.applyPlan();
  }
  /**
   * TODO G7: DJ-Cue getrennt auf das Kopfhörergerät (Pioneer-Logik). `null` =
   * Cue wie bisher im Monitor-Mix. `mix` 0 = nur Cue, 1 = nur Main; `gain` =
   * Kopfhörerpegel. Wirkt nur für den Mixer-Halter; privat, kein Weg ins Main.
   */
  setCueDevice(cfg: { mix: number; gain: number } | null): void {
    if (cfg && (!Number.isFinite(cfg.mix) || !Number.isFinite(cfg.gain))) return;
    this.cueDevice = cfg ? { mix: Math.max(0, Math.min(1, cfg.mix)), gain: Math.max(0, Math.min(1, cfg.gain)) } : null;
    this.applyPlan();
  }
  getCueDevice(): { mix: number; gain: number } | null { return this.cueDevice ? { ...this.cueDevice } : null; }
  /** Remote private Main is local monitoring only; never reconnect it to Main. */
  setPrivateMainPresent(present: boolean): void { this.privateMain = present; this.applyPlan(); }
  isMainHolderActive(): boolean { return this.mainHolderActive; }

  /** Aktuelle Abhörwahl (für den Neustart der Audio-Engine). */
  getRequest(): Readonly<{ source: MonitorSource; mon: MonitorUser; track?: TrackType; tracks?: readonly TrackType[] }> { return this.request; }

  setTrackReleased(track: TrackType, released: boolean): void {
    if (released) this.released.add(track);
    else this.released.delete(track);
  }
  isTrackReleased(track: TrackType): boolean { return this.released.has(track); }

  /** Darf dieser lokale User den Track laden? (DJ immer, andere nur bei Freigabe.) */
  canLoadTrack(track: TrackType): boolean {
    return this.mainHolderActive || this.released.has(track);
  }

  /**
   * Berechnet den Abhörplan neu (reine Policy in `core/audio/monitorRouting`)
   * und überträgt ihn auf den V2-Live-Sink (einziger hörbarer Monitor-Weg).
   */
  applyPlan(): void {
    const req = this.request;
    // DJ-PFL: vorgehörte Kanäle (pre-fader) kommen zum Main dazu, ebenso die eigenen Plugins,
    // die (noch) nicht im Main sind (`req.tracks`). MAIN-Bus/Master-Stream bleiben unverändert.
    const pflMix: Partial<Record<TrackType, number>> = Object.fromEntries(BUS_TRACKS.map(t => [t, 0]));
    this.pfl.forEach((t) => { pflMix[t] = 1; });
    if (this.pfl.size > 0 || this.cueDevice) req.tracks?.forEach((t) => { pflMix[t] = 1; });

    const separateCue = this.cueDevice !== null && this.mainHolderActive;
    this.policy = separateCue
      // TODO G7: Booth/Monitor hört nur Main; der Cue-Bus (PFL-Kanäle und eigene Plugins außerhalb des Main) geht
      // ausschließlich auf den Kopfhörerausgang.
      ? { ...planMonitorRouting({ source: 'MAIN', mon: req.mon, baseMix: pflMix, cueLevel: 1 }), headphoneCue: { ...this.cueDevice! } }
      : planMonitorRouting({
      source: this.pfl.size > 0 && this.mainHolderActive ? 'MIX' : req.source,
      mon: req.mon,
      track: this.pfl.size > 0 ? undefined : req.track,
      tracks: this.pfl.size > 0 ? undefined : req.tracks,
      baseMix: this.pfl.size > 0 ? pflMix : (this.trackGain[req.mon] ?? {}),
      cueLevel: this.pfl.size > 0 ? 1 : (this.levels[req.mon] ?? 1),
      });
    if (this.preview) {
      const { track, gain } = this.preview, audible = separateCue || this.policy.cueGain > 0;
      const cueTracks = { ...this.policy.cueTracks };
      if (!audible) for (const t of BUS_TRACKS) cueTracks[t] = 0;
      cueTracks[track] = gain;
      this.policy = { ...this.policy, cueTracks, cueGain: audible ? this.policy.cueGain : 1 };
    }
    // UI-2026-11-06-003: lokaler Hörpegel gehört in JEDEN publizierten Plan –
    // sonst würde die nächste Routing-Änderung (Quelle/PFL) den Regler
    // zurücksetzen. Der wirksame MAIN-Abhörpegel ist Policy × Regler; der
    // Roh-Wert steht zusätzlich in `localMonitorGain` (Diagnose/UI). Genau
    // `mainMonitorGain` ist Teil des Dedupe-Schlüssels des V2-Sinks – eine reine
    // Reglerbewegung wird dadurch wirklich gesendet.
    this.plan = {
      ...this.policy,
      mainMonitorGain: this.policy.mainMonitorGain * this.localGain,
      cueGain: this.policy.cueGain * this.localGain,
      localMonitorGain: this.localGain,
    };
    this.deps.getSink().setMonitorRouting(this.getSinkPlan());
    this.deps.onPlan?.(this.plan);
  }

  /**
   * Der Plan für die lokale Tonausgabe – jede Stelle, die ihn an den Sink schickt, nimmt diesen.
   * Ohne Mixer trägt der eigene Main nur die eigenen Plugins (für den DJ). Hier hört man sie über den
   * Cue-Weg und den Main der anderen vom DJ; beides zusammen wäre doppelt.
   */
  getSinkPlan(): MonitorRoutingPlan {
    return this.mainHolderActive ? this.plan : { ...this.plan, mainMonitorGain: 0 };
  }

  /** Aktueller Abhörplan (für Export/Diagnose). */
  getPlan(): MonitorRoutingPlan {
    return this.plan;
  }

  /**
   * Übernimmt einen importierten Session-Monitor-Plan (Quelle + Cue-Matrix des
   * Ziel-Monitors) und wendet ihn an.
   */
  importRoutingPlan(plan: MonitorRoutingPlan & { soloTrack?: TrackType | null }): void {
    this.request = { source: plan.source, mon: plan.mon, track: plan.soloTrack ?? undefined };
    if (this.trackGain[plan.mon]) this.trackGain[plan.mon] = { ...plan.cueTracks };
    this.applyPlan();
  }

  /** Setzt den Abhör-Zustand zurück (dispose) – ohne an die Senke zu publizieren. */
  reset(): void {
    this.request = { source: 'MAIN', mon: 'MON1' };
    this.policy = defaultMonitorPlan('MON1');
    this.plan = {
      ...this.policy,
      mainMonitorGain: this.policy.mainMonitorGain * this.localGain,
      cueGain: this.policy.cueGain * this.localGain,
      localMonitorGain: this.localGain,
    };
    this.pfl.clear();
    this.privateMain = false;
    this.preview = null;
    this.cueDevice = null;
  }
}
