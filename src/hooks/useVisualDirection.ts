import { useCallback, useEffect, useRef, useState } from 'react';
import { sessionIdentityHeaders } from '../core/session/sessionIdentity';
import type { ShowScene } from '../core/visual/showOrchestrator';
import type { AudioFeatures } from '../core/visual/types';
import { sanitizeDecision, type Decision, type VisualLook } from '../core/visual/visAgent';
import { VisDirection, catalogOf, type LookSource, type ShowDirection } from '../core/visual/visDirection';
import { VISUALS_SWITCH_KEY } from '../core/visual/visualsSwitch';
import { isPluginSettingsHolder } from '../utils/pluginSettings';
import { storageGetJson, storageSetJson } from '../utils/storage';

/** Session-Speicher (Server): Regie an/aus. Ohne Eintrag ist sie an. */
export const DIRECTION_KEY = 'am.visuals.direction';
const HOLDER_CHECK_MS = 500;
/** Nach einem beantworteten Textwunsch darf das Modell so lange auch bei Abschnittswechseln mitreden (Server begrenzt nochmals). */
const MODEL_WINDOW_MS = 10 * 60_000;
const MODEL_TIMEOUT_MS = 12_000;
const HINT = 'Nicht verstanden. Beispiele: ruhiger, härter, düster, Feuer, mehr Effekte, weiche Übergänge, automatisch.';

/** Diagnose: Kosten der Regie auf dem Hauptthread und aktueller Stand (Browsertest, Fehlersuche). */
export interface DirectionStats { steps: number; totalMs: number; maxMs: number; revision: number; source: LookSource | 'off'; look: VisualLook | null }

export interface VisualDirectionApi {
  /** Regie läuft: Schalter an und dieser Nutzer hält das Mischpult. */
  active: boolean;
  holder: boolean;
  enabled: boolean;
  setEnabled: (on: boolean) => void;
  /** Rückmeldung zum letzten Textwunsch. */
  note: string;
  request: (text: string) => void;
  /** Handeingriff; `false`, wenn die Regie nicht läuft. */
  override: (look: Partial<VisualLook>) => boolean;
  /** Ein Bild; `null` = Regie aus. Unter `hold` (Reduced-Motion) bleibt der Look stehen. */
  step: (nowMs: number, features: AudioFeatures, phaseId: string, hold: boolean) => ShowDirection | null;
}

/** Regie nur für den Mixer-Halter und nur, solange der Visuals-Schalter der Session an ist. */
const mayDirect = (): boolean => isPluginSettingsHolder('mixer') && storageGetJson<boolean>(VISUALS_SWITCH_KEY) === true;

/** Modellvorschlag über den Server; jede Störung ist `null`, die Regeln laufen weiter. */
async function askModel(d: VisDirection, request?: string): Promise<Decision | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_TIMEOUT_MS);
  try {
    const { bpm, energy, section, sectionIndex } = d.music;
    const res = await fetch('/api/visual/director', {
      method: 'POST', credentials: 'same-origin', signal: controller.signal,
      headers: { ...sessionIdentityHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ music: { bpm, energy, section, sectionIndex }, look: d.look, catalog: { moods: d.catalog.moods, energies: d.catalog.energies }, request }),
    });
    const body = res.ok ? (await res.json()) as { ok?: boolean; decision?: unknown } : null;
    return body?.ok ? sanitizeDecision(body.decision, d.catalog) : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Laufende Regie der Visuals für den Mixer-Halter. Kein eigener Zeitgeber: sie rechnet im Bildtakt der Vorschau mit. */
export function useVisualDirection(scenes: readonly ShowScene[], presetId: string, onLook: (look: VisualLook | null) => void): VisualDirectionApi {
  const [enabled, setEnabledState] = useState(() => storageGetJson<{ enabled?: boolean }>(DIRECTION_KEY)?.enabled !== false);
  const [holder, setHolder] = useState(mayDirect);
  const [note, setNote] = useState('');
  const activeRef = useRef(enabled && holder);
  const enabledRef = useRef(enabled);
  const directionRef = useRef<VisDirection | null>(null);
  const presetRef = useRef(presetId);
  const onLookRef = useRef(onLook);
  const checkedAtRef = useRef(-Infinity);
  const sectionRef = useRef(0);
  const modelUntilRef = useRef(-Infinity);
  const wishRef = useRef(0);
  const statsRef = useRef<DirectionStats>({ steps: 0, totalMs: 0, maxMs: 0, revision: 0, source: 'off', look: null });
  useEffect(() => { presetRef.current = presetId; onLookRef.current = onLook; });
  const active = enabled && holder;

  useEffect(() => {
    activeRef.current = active;
    if (active) return;
    // Aus oder Mischpult abgegeben: keine Regie mehr, Vorschau und Pod führen sich wieder selbst.
    directionRef.current = null;
    modelUntilRef.current = -Infinity;
    wishRef.current += 1;
    Object.assign(statsRef.current, { source: 'off', look: null });
    onLookRef.current(null);
  }, [active]);

  useEffect(() => {
    if (directionRef.current) directionRef.current.catalog = catalogOf(scenes);
  }, [scenes]);
  const scenesRef = useRef(scenes);
  useEffect(() => { scenesRef.current = scenes; }, [scenes]);

  useEffect(() => {
    const w = window as unknown as { __visualDirection?: DirectionStats };
    w.__visualDirection = statsRef.current;
    return () => { delete w.__visualDirection; };
  }, []);

  const publish = useCallback((d: VisDirection) => {
    Object.assign(statsRef.current, { revision: d.revision, source: d.source, look: d.look });
    onLookRef.current(d.look);
  }, []);

  const step = useCallback((nowMs: number, features: AudioFeatures, phaseId: string, hold: boolean): ShowDirection | null => {
    if (nowMs - checkedAtRef.current > HOLDER_CHECK_MS) {
      checkedAtRef.current = nowMs;
      const now = mayDirect();
      setHolder((prev) => (prev === now ? prev : now));
      activeRef.current = now && enabledRef.current;
    }
    if (!activeRef.current) return null;
    let d = directionRef.current;
    if (!d) {
      d = new VisDirection(Math.floor(performance.timeOrigin) >>> 0, { presetId: presetRef.current, catalog: catalogOf(scenesRef.current) });
      directionRef.current = d;
      sectionRef.current = 0;
      publish(d);
    }
    if (hold) return { look: d.look, cut: false };
    const t0 = performance.now();
    const changed = d.observe(features, phaseId, nowMs);
    const ms = performance.now() - t0;
    const stats = statsRef.current;
    stats.steps += 1;
    stats.totalMs += ms;
    stats.maxMs = Math.max(stats.maxMs, ms);
    if (changed) publish(d);
    if (d.music.sectionIndex !== sectionRef.current) {
      sectionRef.current = d.music.sectionIndex;
      if (nowMs < modelUntilRef.current) {
        const asked = d;
        const section = d.music.sectionIndex;
        void askModel(asked).then((decision) => {
          // Veraltet, sobald ein neuer Abschnitt läuft oder die Regie inzwischen aus ist.
          if (decision && directionRef.current === asked && asked.music.sectionIndex === section) asked.propose(decision, performance.now());
        });
      }
    }
    return { look: d.look, cut: d.cut };
  }, [publish]);

  const override = useCallback((look: Partial<VisualLook>): boolean => {
    const d = directionRef.current;
    if (!d || !activeRef.current) return false;
    d.override(look, performance.now());
    publish(d);
    return true;
  }, [publish]);

  const request = useCallback((text: string) => {
    const d = directionRef.current;
    const wish = text.trim();
    if (!d || !activeRef.current || !wish) return;
    const id = ++wishRef.current;
    const understood = d.request(wish, performance.now());
    setNote(understood ? `Regie: ${understood}` : 'Regie denkt nach …');
    void askModel(d, wish).then((decision) => {
      if (wishRef.current !== id || directionRef.current !== d) return;
      if (decision) {
        modelUntilRef.current = performance.now() + MODEL_WINDOW_MS;
        d.propose(decision, performance.now(), 'text');
        setNote(`Regie: ${decision.note || understood || 'umgesetzt'}`);
      } else if (!understood) setNote(HINT);
    });
  }, []);

  const setEnabled = useCallback((on: boolean) => {
    storageSetJson(DIRECTION_KEY, { enabled: on });
    enabledRef.current = on;
    setEnabledState(on);
    setNote('');
  }, []);

  return { active, holder, enabled, setEnabled, note, request, override, step };
}
