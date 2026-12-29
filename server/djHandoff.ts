import { randomUUID } from 'node:crypto';
import {
  handoffText, planTitles, sanitizeDeskNow, sanitizeDropPlan, sanitizeHandoffAudio,
  type DeskNow, type HandoffEntry, type HandoffOrigin, type HandoffState, type HandoffStatus,
} from '../src/core/session/djHandoff';
import type { SessionRuntime } from './sessionRuntime';

/**
 * „Für den DJ“ – Übergabe von Drops (dropMONK) und erzeugtem Audio (voiceMONK, songMONK).
 *
 * Wer vorschlägt und wer entscheidet, liest der Server bei jedem Aufruf aus der Session
 * (Lock bzw. gültige Delegation), nie aus der Nachricht. Vorschlagen darf nur der Halter des
 * Plugins oder dessen Delegation; entscheiden nur der mixerMONK-Halter, und zwar einmal.
 * Drop-Vorschläge leben von den Titeln auf dem Pult: verschwindet einer, verfallen sie sichtbar.
 */
export const HANDOFF_LIMITS = {
  openDrops: 12, audio: 40, done: 10,
  dropMs: 10 * 60_000, audioMs: 12 * 3_600_000, doneMs: 2 * 60_000,
} as const;

export interface DjHandoffDeps {
  ownerOf: (pluginId: string) => string | null;
  modeOf: (pluginId: string) => string | undefined;
  delegationValid: (pluginId: string, generationId: string, userId: string) => boolean;
  /** Wie Übernahme und Delegation: nur mit prozesslokalem Lock-Backend. */
  singleCoordinator?: () => boolean;
  now?: () => number;
  onChange?: (state: HandoffState) => void;
}
export type HandoffResult = { ok: true; entry: HandoffEntry } | { ok: false; reason: string };
const no = (reason: string): HandoffResult => ({ ok: false, reason });
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

export class DjHandoff {
  private entries: HandoffEntry[] = [];
  private desk: DeskNow | null = null;
  constructor(private readonly deps: DjHandoffDeps) {}
  private now(): number { return (this.deps.now ?? Date.now)(); }
  state(): HandoffState { return { entries: this.entries.map((e) => ({ ...e })), desk: this.desk }; }

  /** Vorschlag bzw. fertiges Audio des Plugin-Halters. */
  propose(userId: string, raw: unknown): HandoffResult {
    const m = rec(raw);
    const origin = (['drop', 'voice', 'song'] as const).find((o) => o === m.origin);
    if (!origin || !userId) return no('invalid');
    if (this.deps.singleCoordinator && !this.deps.singleCoordinator()) return no('shared-lock-backend');
    if (!this.mayPropose(origin, userId, m.delegationGeneration)) return no('not-holder');
    this.tidy();
    const plan = origin === 'drop' ? sanitizeDropPlan(m.plan) : null;
    const audio = origin === 'drop' ? null : sanitizeHandoffAudio(m.audio);
    if (!plan && !audio) return no('invalid');
    if (plan && this.missingTitle(plan)) return no('title-gone');
    const same = JSON.stringify(plan ?? audio?.url);
    const twin = this.entries.find((e) => e.status === 'open' && JSON.stringify(e.plan ?? e.audio?.url) === same);
    if (twin) return { ok: true, entry: { ...twin } };
    const entry: HandoffEntry = {
      id: randomUUID(), origin, title: handoffText(m.title, 120) || (audio?.name ?? 'Drop'), detail: handoffText(m.detail, 200),
      by: userId, at: this.now(), status: 'open', ...(plan ? { plan } : {}), ...(audio ? { audio } : {}),
    };
    this.entries.push(entry);
    this.tidy();
    this.changed();
    return { ok: true, entry: { ...entry } };
  }

  /** Ja/Nein des DJ. Gilt einmal; ein verfallener oder entschiedener Eintrag bleibt entschieden. */
  decide(userId: string, id: unknown, accept: boolean): HandoffResult {
    if (!userId || this.deps.ownerOf('mixer') !== userId) return no('not-dj');
    if (this.tidy()) this.changed();
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return no('unknown');
    if (entry.status !== 'open') return no(entry.status === 'expired' ? 'expired' : 'already-decided');
    // Ein Drop gilt für das Pult dessen, der ihn freigibt.
    if (accept && entry.plan && planTitles(entry.plan).length > 0 && this.desk?.by !== userId) return no('title-gone');
    this.finish(entry, accept ? 'approved' : 'rejected');
    this.tidy();
    this.changed();
    return { ok: true, entry: { ...entry } };
  }

  /** Zurückziehen: wer das Plugin hält (oder als dessen Delegation arbeitet). */
  withdraw(userId: string, id: unknown, generation?: unknown): HandoffResult {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return no('unknown');
    if (!this.mayPropose(entry.origin, userId, generation)) return no('not-holder');
    if (entry.status !== 'open') return no('already-decided');
    this.finish(entry, 'withdrawn', 'zurückgezogen');
    this.changed();
    return { ok: true, entry: { ...entry } };
  }

  /** Stand des Pults; nur der Mixer-Halter. */
  setDesk(userId: string, raw: unknown): boolean {
    if (!userId || this.deps.ownerOf('mixer') !== userId) return false;
    const desk = sanitizeDeskNow(raw);
    if (!desk) return false;
    this.desk = { ...desk, by: userId, at: this.now() };
    this.tidy();
    this.changed();
    return true;
  }

  /** Uhr und Rechtewechsel: Veraltetes verfällt, Altes verschwindet. */
  sweep(): void { if (this.tidy()) this.changed(); }
  clear(): void { this.entries = []; this.desk = null; this.changed(); }

  private mayPropose(origin: HandoffOrigin, userId: string, generation: unknown): boolean {
    const mode = this.deps.modeOf(origin);
    if (origin === 'drop' && (!mode || mode === 'OFF')) return false;
    if (this.deps.ownerOf(origin) === userId) return true;
    return typeof generation === 'string' && generation !== '' && this.deps.delegationValid(origin, generation, userId);
  }
  private missingTitle(plan: NonNullable<HandoffEntry['plan']>): boolean {
    return planTitles(plan).some((t) => !this.desk?.titles.some((x) => x.channel === t.channel && x.url === t.url));
  }
  private finish(entry: HandoffEntry, status: HandoffStatus, reason?: string): void {
    entry.status = status; entry.decidedAt = this.now();
    if (reason) entry.reason = reason;
  }
  /** `true`, wenn sich etwas geändert hat. */
  private tidy(): boolean {
    const now = this.now(), before = this.entries.length;
    let changed = false;
    const expire = (e: HandoffEntry, reason: string) => { this.finish(e, 'expired', reason); changed = true; };
    // Neuer DJ, anderes Pult: der Stand des Vorgängers gilt nicht weiter.
    if (this.desk && this.desk.by !== this.deps.ownerOf('mixer')) { this.desk = null; changed = true; }
    const dropOff = (this.deps.modeOf('drop') ?? 'OFF') === 'OFF';
    for (const e of this.entries) {
      if (e.status !== 'open' || !e.plan) continue;
      if (dropOff) expire(e, 'dropMONK ist aus');
      else if (this.missingTitle(e.plan)) expire(e, 'Titel gewechselt');
      else if (now - e.at > HANDOFF_LIMITS.dropMs) expire(e, 'zu alt');
    }
    const open = this.entries.filter((e) => e.status === 'open' && e.plan);
    for (const e of open.slice(0, Math.max(0, open.length - HANDOFF_LIMITS.openDrops))) expire(e, 'durch neue Vorschläge ersetzt');
    // Audio bleibt nach dem Laden abrufbar; nur Abgelehntes geht. Die Bibliothekskopie bleibt in jedem Fall.
    const audio = this.entries.filter((e) => e.audio && e.status !== 'rejected' && e.status !== 'withdrawn' && now - e.at <= HANDOFF_LIMITS.audioMs);
    const keptAudio = new Set(audio.slice(-HANDOFF_LIMITS.audio));
    const done = this.entries.filter((e) => e.plan && e.status !== 'open' && now - (e.decidedAt ?? 0) <= HANDOFF_LIMITS.doneMs)
      .sort((a, b) => (a.decidedAt ?? 0) - (b.decidedAt ?? 0));
    const keptDone = new Set(done.slice(-HANDOFF_LIMITS.done));
    this.entries = this.entries.filter((e) => (e.audio ? keptAudio.has(e) : e.status === 'open' || keptDone.has(e)));
    return changed || this.entries.length !== before;
  }
  private changed(): void { this.deps.onChange?.(this.state()); }
}

interface HandoffSocket {
  data?: { sessionUserId?: string; sessionRole?: string };
  on(event: string, fn: (data: unknown, ack?: (result: unknown) => void) => void): void;
  emit(event: string, value: unknown): void;
}

/** Anschluss an den Echtzeit-Hub: eine Liste je Session, Identität immer vom Socket. */
export function attachDjHandoff(deps: {
  sessionRuntime: SessionRuntime;
  canMutate: (data: HandoffSocket['data']) => boolean;
  broadcast: (event: string, value: unknown) => void;
  audit: (userId: string, role: string, action: string, ok: boolean, detail: string) => void;
}): { register: (socket: HandoffSocket) => void; sendTo: (socket: HandoffSocket) => void; close: () => void } {
  const rt = deps.sessionRuntime;
  const handoff = new DjHandoff({
    ownerOf: (id) => rt.session.lockOwner(id),
    modeOf: (id) => rt.session.snapshot().modules[id]?.state,
    delegationValid: (pluginId, generationId, userId) => rt.delegations.valid({ pluginId, generationId }, userId, pluginId),
    singleCoordinator: () => rt.lockBackend() === 'memory',
    onChange: (state) => deps.broadcast('dj-handoff', state),
  });
  // Rechtewechsel und Aus melden sich mitten in einer Session-Transaktion: erst danach aufräumen.
  const offAuthority = rt.onAuthorityChange((reason) => queueMicrotask(() => (reason === 'session-switch' ? handoff.clear() : handoff.sweep())));
  const timer = setInterval(() => handoff.sweep(), 5000);
  timer.unref?.();
  return {
    sendTo: (socket) => socket.emit('dj-handoff', handoff.state()),
    close: () => { clearInterval(timer); offAuthority(); },
    register: (socket) => {
      const on = (event: string, action: string, run: (userId: string, data: Record<string, unknown>) => HandoffResult) => {
        socket.on(event, (data, ack) => {
          const reply = typeof ack === 'function' ? ack : undefined;
          if (!deps.canMutate(socket.data)) { reply?.({ ok: false, reason: 'forbidden' }); return; }
          const userId = String(socket.data?.sessionUserId ?? '');
          const result = run(userId, rec(data));
          deps.audit(userId, String(socket.data?.sessionRole ?? 'guest'), action, result.ok, result.ok ? `${result.entry.origin}:${result.entry.status}` : result.reason);
          reply?.(result);
        });
      };
      on('dj-handoff-propose', 'DJ_HANDOFF_PROPOSE', (u, d) => handoff.propose(u, d));
      on('dj-handoff-decide', 'DJ_HANDOFF_DECIDE', (u, d) => handoff.decide(u, d.id, d.accept === true));
      on('dj-handoff-withdraw', 'DJ_HANDOFF_WITHDRAW', (u, d) => handoff.withdraw(u, d.id, d.delegationGeneration));
      socket.on('dj-handoff-desk', (data) => { if (deps.canMutate(socket.data)) handoff.setDesk(String(socket.data?.sessionUserId ?? ''), data); });
    },
  };
}
