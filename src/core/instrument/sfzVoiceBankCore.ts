/**
 * audioMONASTRY · SFZ-Voice-Bank (parserfrei, Audio-Thread-tauglich)
 * ==================================================================
 * RT-AUDIT-P1-010: Stimmenverwaltung für SFZ-Instrumente OHNE Text-Parser.
 * Der Audio-Thread (`v2SinkProcessor`) lädt hier nur fertige Regionen-Tabellen
 * (`loadParsed`), die der Main-Thread mit `parseSfz()` erzeugt hat. Vorher
 * parste der Prozessor den SFZ-Text im Message-Handler des Audio-Threads.
 *
 *   * Region-Auswahl über `matchRegion()` (Key-Ranges, Velocity-Layer,
 *     Round-Robin, Loops) aus `sfzRegion.ts`
 *   * Voice-Pool (max. 16, LRU-Stealing), AD-Hüllkurve (Attack/Release aus
 *     Region bzw. Default), Loop-Wiedergabe (`loop_continuous`), Note-Off
 *   * Sample-Quellen als Map `sampleName -> Float32Array`
 *
 * `SfzVoiceBank` (`sfzVoice.ts`) erweitert diese Klasse um `load(sfzText)` für
 * den Main-Thread.
 */
import { matchRegion, type SfzRegion } from './sfzRegion';

export interface SfzSourceMap {
  [sample: string]: Float32Array;
}

interface SfzVoice {
  region: SfzRegion;
  source: Float32Array;
  pos: number;
  active: boolean;
  releasing: boolean;
  noteHz: number;
  /** Abspielrate der Taste gegen den Grundton der Region. */
  step: number;
  velocity: number;
  age: number;
  envPos: number;
  voicesAmpRelease: number;
}

const MAX_VOICES = 16;

export class SfzVoiceBankCore {
  private regions: readonly SfzRegion[] = [];
  private sources: SfzSourceMap = {};
  private voices: SfzVoice[] = [];
  private sampleRate: number;
  private roundRobin = 0;
  private ageCounter = 0;
  private attackSec: number;
  private releaseSec: number;
  // MIDI-Ausdruck (Pitchbend → Abspielrate, CC7×CC11 → Gain). Ziel per
  // Nachricht, Ist-Wert pro Sample einpolig geglättet (~5 ms) gegen Klicks.
  private rateTarget = 1;
  private rate = 1;
  private gainTarget = 1;
  private gain = 1;
  private readonly smoothK: number;

  constructor(sampleRate = 48000, attackSec = 0.002, releaseSec = 0.08) {
    this.sampleRate = Math.max(8000, sampleRate);
    this.attackSec = attackSec;
    this.releaseSec = releaseSec;
    this.smoothK = 1 - Math.exp(-1 / (0.005 * this.sampleRate));
  }

  /** Pitchbend (Halbtöne, ±48) und Lautstärkefaktor (0..1); allokationsfrei. */
  setControl(bendSemis: number, gain: number): void {
    if (Number.isFinite(bendSemis)) this.rateTarget = Math.pow(2, Math.max(-48, Math.min(48, bendSemis)) / 12);
    if (Number.isFinite(gain)) this.gainTarget = Math.max(0, Math.min(1, gain));
  }

  /** Aktuelle (geglättete) Abspielrate und Gain – für Tests/Diagnose. */
  get controlState(): { rate: number; gain: number } {
    return { rate: this.rate, gain: this.gain };
  }

  /**
   * Lädt eine bereits geparste Regionen-Tabelle + Sample-Buffer und ersetzt
   * das Instrument. Kein Parsing – im Audio-Thread zulässig (Message-Handler,
   * nicht im Render-Pfad).
   */
  loadParsed(regions: readonly SfzRegion[], sources: SfzSourceMap): void {
    this.regions = regions;
    this.sources = sources;
    this.voices = [];
  }

  get regionCount(): number {
    return this.regions.length;
  }

  /** True, wenn aktuell mindestens eine aktive oder ausklingende Stimme läuft. */
  hasActiveVoices(): boolean {
    // Index-Schleife statt `some(() => …)`: pro Block aufgerufen, keine Closure.
    const voices = this.voices;
    for (let i = 0; i < voices.length; i++) {
      if (voices[i].active) return true;
    }
    return false;
  }

  noteOn(note: number, velocity = 100): void {
    if (this.regions.length === 0) return;
    const region = matchRegion(this.regions, note, velocity, { roundRobin: this.roundRobin++ });
    if (!region?.sample) return;
    const source = this.sources[region.sample];
    if (!source || source.length === 0) return;

    // SFZ: `key` setzt auch den Grundton, sonst gilt pitch_keycenter (Standard 60).
    const step = Math.pow(2, (note - (region.pitchKeycenter ?? region.key ?? 60) + (region.tune ?? 0) / 100) / 12);

    // Freie Stimme, sonst neue; erst bei vollem Satz eine ausklingende oder die älteste.
    let voice = this.voices.find((v) => !v.active);
    if (!voice && this.voices.length >= MAX_VOICES) {
      let oldest = this.voices[0];
      for (const v of this.voices) if (v.age < oldest.age) oldest = v;
      voice = this.voices.find((v) => v.releasing) ?? oldest;
    }
    if (voice) {
      voice.region = region;
      voice.source = source;
      voice.pos = 0;
      voice.active = true;
      voice.releasing = false;
      voice.noteHz = note;
      voice.step = step;
      voice.velocity = velocity / 127;
      voice.age = ++this.ageCounter;
      voice.envPos = 0;
      voice.voicesAmpRelease = 0;
    } else {
      this.voices.push({ region, source, pos: 0, active: true, releasing: false, noteHz: note, step, velocity: velocity / 127, age: ++this.ageCounter, envPos: 0, voicesAmpRelease: 0 });
    }
  }

  noteOff(note: number): void {
    for (const v of this.voices) {
      if (Math.abs(v.noteHz - note) < 0.5 && !v.releasing) v.releasing = true;
    }
  }

  /** Rendert einen Block (wird zuerst genullt). Allokationsfrei (Index-Schleifen). */
  renderBlock(out: Float32Array, blockLen: number): void {
    out.fill(0);
    const voices = this.voices;
    const k = this.smoothK;
    for (let i = 0; i < blockLen; i++) {
      this.rate += (this.rateTarget - this.rate) * k;
      this.gain += (this.gainTarget - this.gain) * k;
      const rate = this.rate;
      let mix = 0;
      for (let k = 0; k < voices.length; k++) {
        const v = voices[k];
        if (!v.active) continue;
        // Loop-Logik: loop_continuous springt an loop_start zurück.
        if (v.pos >= v.source.length) {
          if (v.region.loopMode === 'loop_continuous' && (v.region.loopStart ?? 0) < v.source.length) {
            v.pos = Math.max(0, v.region.loopStart ?? 0);
          } else {
            v.active = false;
            continue;
          }
        }
        const idx = Math.floor(v.pos);
        const frac = v.pos - idx;
        const next = Math.min(idx + 1, v.source.length - 1);
        const s = v.source[idx] + (v.source[next] - v.source[idx]) * frac;

        // AD-Hüllkurve: kurzer Attack, Release nach Note-Off.
        const rel = this.releaseSec * this.sampleRate;
        const atk = Math.max(1, this.attackSec * this.sampleRate);
        let env = 1;
        if (v.releasing) {
          env = Math.max(0, 1 - (v.voicesAmpRelease ?? 0));
        } else {
          env = Math.min(1, v.envPos / atk);
          v.envPos += 1;
        }
        if (v.releasing) {
          v.voicesAmpRelease = (v.voicesAmpRelease ?? 0) + 1 / rel;
          if (v.voicesAmpRelease >= 1) v.active = false;
        }
        mix += s * env * v.velocity;
        v.pos += rate * v.step;
      }
      mix *= this.gain;
      if (!Number.isFinite(mix)) mix = 0;
      out[i] = Math.max(-1, Math.min(1, mix));
    }
  }
}
