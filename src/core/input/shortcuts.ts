/**
 * TODO K3: zentrale Tastaturkürzel (reine Logik, ohne DOM-Seiteneffekte).
 *
 * - Eine Tabelle (`SHORTCUTS`) ist die einzige Quelle für Belegung und Übersicht.
 * - Kein Kürzel überschreibt reservierte Browser-Kürzel (`RESERVED_BROWSER_COMBOS`).
 * - Ausführung nur über vorhandene, lock-geprüfte Wege: Transport und Decks
 *   nur für den mixerMONK-Halter; Undo/Redo wirkt global auf das zuletzt
 *   selbst bediente und gehaltene/delegierte Plugin (`resolveUndoTarget`),
 *   der Server prüft weiter Halter/Delegation; Metronom ist privat (eigener Monitor).
 * - Nichts wird auf dem Gerät gespeichert.
 */

export type DeckSide = 'L' | 'R';

export type ShortcutAction =
  | { kind: 'transport' }
  | { kind: 'metronome' }
  | { kind: 'help' }
  | { kind: 'closeHelp' }
  | { kind: 'undo' }
  | { kind: 'redo' }
  /** G3: `event` = drücken/loslassen (Slip: halten spielt ab Cue); ohne = Antippen. */
  | { kind: 'hotCue'; side: DeckSide; index: number; event?: 'down' | 'up' }
  | { kind: 'loopIn'; side: DeckSide }
  | { kind: 'loopOut'; side: DeckSide }
  | { kind: 'reloop'; side: DeckSide }
  | { kind: 'loopHalve'; side: DeckSide }
  | { kind: 'loopDouble'; side: DeckSide }
  // Nur über MIDI-Ziele (useMappingApply.ts), keine eigene Taste:
  | { kind: 'cue'; side: DeckSide; event: 'down' | 'up' }
  | { kind: 'beatJump'; side: DeckSide; beats: number }
  | { kind: 'quantize'; side: DeckSide }
  | { kind: 'tempo'; side: DeckSide; pitch: number }
  | { kind: 'play'; side: DeckSide }
  | { kind: 'keyLock'; side: DeckSide; on: boolean }
  | { kind: 'slip'; side: DeckSide; on: boolean }
  /** E3: MASTER-Taste (Tempo-Master-Deck, Mixer-Session). */
  | { kind: 'master'; side: DeckSide }
  /** E4/G3: Jog-Teller oben berührt (Scratch, wenn Scratch-Modus an). */
  | { kind: 'jogTouch'; side: DeckSide; on: boolean }
  /** E4: Jog-Bewegung 0..1 (Mitte 0,5): Scratch-Rate bei Berührung, sonst Nudge. */
  | { kind: 'jog'; side: DeckSide; value: number };

/** Minimaler Ausschnitt aus KeyboardEvent (testbar ohne DOM). */
export interface KeyLike {
  key: string;
  code: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface ShortcutEntry {
  /** Anzeige in der Übersicht. */
  keys: string;
  label: string;
  /** Kombination für den Kollisionsabgleich, z. B. "mod+z", "shift+digit1", "space". */
  combo: string;
}

const deckEntries = (side: DeckSide, shift: boolean): ShortcutEntry[] => {
  const pre = shift ? 'Umschalt+' : '';
  const c = shift ? 'shift+' : '';
  const d = side === 'L' ? 'Deck links' : 'Deck rechts';
  return [
    ...'ABCDEFGH'.split('').map((l, i) => ({ keys: `${pre}${i + 1}`, label: `${d}: Hot Cue ${l}`, combo: `${c}digit${i + 1}` })),
    { keys: `${pre}I`, label: `${d}: Loop In`, combo: `${c}keyi` },
    { keys: `${pre}O`, label: `${d}: Loop Out`, combo: `${c}keyo` },
    { keys: `${pre}L`, label: `${d}: Reloop / Exit`, combo: `${c}keyl` },
  ];
};

export const SHORTCUTS: readonly ShortcutEntry[] = [
  { keys: 'Leertaste', label: 'Main Play / Stop (nur mixerMONK-Halter)', combo: 'space' },
  { keys: 'M', label: 'Metronom im eigenen Monitor an/aus', combo: 'keym' },
  { keys: 'Strg/⌘+Z', label: 'Rückgängig (zuletzt bedientes eigenes Plugin)', combo: 'mod+keyz' },
  { keys: 'Strg/⌘+Umschalt+Z', label: 'Wiederholen (zuletzt bedientes eigenes Plugin)', combo: 'mod+shift+keyz' },
  { keys: 'Strg/⌘+Y', label: 'Wiederholen (zuletzt bedientes eigenes Plugin)', combo: 'mod+keyy' },
  ...deckEntries('L', false),
  ...deckEntries('R', true),
  { keys: '?', label: 'Diese Übersicht', combo: 'shift+slash' },
  { keys: 'Esc', label: 'Übersicht schließen', combo: 'escape' },
];

/** Browser-/System-Kürzel, die nie belegt werden dürfen. */
export const RESERVED_BROWSER_COMBOS: readonly string[] = [
  'mod+keyw', 'mod+keyt', 'mod+keyn', 'mod+keyl', 'mod+keyr', 'mod+keyq', 'mod+keyp', 'mod+keys',
  'mod+keyf', 'mod+keyd', 'mod+keyh', 'mod+keyj', 'mod+keyk', 'mod+keyo', 'mod+keyu', 'mod+keya',
  'mod+keyc', 'mod+keyv', 'mod+keyx', 'mod+tab', 'mod+shift+tab', 'mod+shift+keyt', 'mod+shift+keyn',
  'mod+shift+keyw', 'mod+shift+keyr', 'mod+shift+keyi', 'mod+shift+keyj', 'mod+shift+keyc',
  'mod+equal', 'mod+minus', 'mod+digit0', 'mod+digit1', 'mod+digit2', 'mod+digit9',
  'alt+arrowleft', 'alt+arrowright', 'f5', 'f11', 'f12', 'tab', 'shift+tab',
];

/** Fokus in einem Texteingabefeld (aiMONK, Suchfelder, contenteditable) → Kürzel ignorieren. */
export function isTextInputTarget(target: unknown): boolean {
  const el = target as { tagName?: unknown; isContentEditable?: unknown; type?: unknown; closest?: (s: string) => unknown } | null;
  if (!el || typeof el !== 'object') return false;
  if (el.isContentEditable === true) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    const t = typeof el.type === 'string' ? el.type.toLowerCase() : 'text';
    return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color', 'file'].includes(t);
  }
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[contenteditable=""], [contenteditable="true"], [role="textbox"]'));
  }
  return false;
}

/** Leertaste auf Buttons/Links bleibt deren native Aktivierung. */
export function isActivatableTarget(target: unknown): boolean {
  const el = target as { tagName?: unknown } | null;
  const tag = el && typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'BUTTON' || tag === 'A' || tag === 'INPUT' || tag === 'SUMMARY';
}

/** Apple-Gerät: ⌘ statt Strg (Mac, iPad/iPhone mit Tastatur). */
export function isApplePlatform(platform: string): boolean {
  return /Mac|iPhone|iPad|iPod/.test(platform);
}

/**
 * Buchstabe laut Beschriftung – auf QWERTZ liegt Z auf `KeyY`, sonst wäre Strg+Z
 * dort „Wiederholen“. Ohne lateinischen Buchstaben gilt die Lage der Taste.
 */
function letterOf(e: KeyLike): string {
  return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : /^Key([A-Z])$/.exec(e.code)?.[1].toLowerCase() ?? '';
}

/** Taste → Aktion; null = nicht belegt (kein preventDefault). */
export function resolveShortcut(e: KeyLike, isMac = false): ShortcutAction | null {
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const otherMod = isMac ? e.ctrlKey : e.metaKey;
  if (otherMod || e.altKey) return null;
  if (mod) {
    if (letterOf(e) === 'z') return e.shiftKey ? { kind: 'redo' } : { kind: 'undo' };
    if (letterOf(e) === 'y' && !e.shiftKey) return { kind: 'redo' };
    return null;
  }
  if (e.key === '?') return { kind: 'help' };
  if (e.key === 'Escape') return { kind: 'closeHelp' };
  const side: DeckSide = e.shiftKey ? 'R' : 'L';
  const digit = /^Digit([1-8])$/.exec(e.code);
  if (digit) return { kind: 'hotCue', side, index: Number(digit[1]) - 1 };
  if (e.code === 'Space') return e.shiftKey ? null : { kind: 'transport' };
  switch (letterOf(e)) {
    case 'm': return e.shiftKey ? null : { kind: 'metronome' };
    case 'i': return { kind: 'loopIn', side };
    case 'o': return { kind: 'loopOut', side };
    case 'l': return { kind: 'reloop', side };
    default: return null;
  }
}

export interface ShortcutDeps {
  isMixerHolder: () => boolean;
  isPlaying: () => boolean;
  play: () => void;
  stop: () => void;
  toggleMetronome: () => void;
  deckAction: (a: Extract<ShortcutAction, { side: DeckSide }>) => void;
  setHelp: (open: boolean | 'toggle') => void;
  /** K3: globales Undo/Redo (siehe `runPluginUndo`). */
  undoRedo: (kind: 'undo' | 'redo') => ShortcutResult;
}

export type ShortcutResult = 'done' | 'denied' | 'delegated';

/** Führt eine Aktion über die übergebenen (lock-geprüften) Wege aus. */
export function runShortcut(a: ShortcutAction, d: ShortcutDeps): ShortcutResult {
  switch (a.kind) {
    case 'undo':
    case 'redo':
      return d.undoRedo(a.kind);
    case 'help': d.setHelp('toggle'); return 'done';
    case 'closeHelp': d.setHelp(false); return 'done';
    case 'metronome': d.toggleMetronome(); return 'done';
    case 'transport':
      if (!d.isMixerHolder()) return 'denied';
      if (d.isPlaying()) d.stop(); else d.play();
      return 'done';
    default:
      if (!d.isMixerHolder()) return 'denied';
      d.deckAction(a);
      return 'done';
  }
}

export const DECK_SHORTCUT_EVENT = 'am:deck-shortcut';
/** K3: kurzer sichtbarer Hinweis, wenn eine Kürzel-/MIDI-Aktion verweigert wurde. */
/** Kanalregler eines Controllers → mixerMONK (`detail`: `DeskChannelControl`). */
export const DESK_CHANNEL_EVENT = 'studio-desk-channel';
export interface DeskChannelControl { index: number; patch: { fader: number } | { pan: number } }

export const DECK_NOTICE_EVENT = 'am:deck-notice';
export const DENIED_NOTICE = 'Nur der mixerMONK-Halter kann Decks und Transport steuern.';
export const METRONOME_TOGGLE_EVENT = 'am:metronome-toggle';

/** K3: Hinweise für globales Undo/Redo (über `ShortcutNotice`). */
export const UNDO_NO_TARGET_NOTICE = 'Rückgängig/Wiederholen: kein eigenes gehaltenes Plugin.';
export const UNDO_AMBIGUOUS_NOTICE = 'Rückgängig/Wiederholen: erst ein eigenes Plugin bedienen.';
export const UNDO_EMPTY_NOTICE = 'Nichts zum Rückgängigmachen.';
export const REDO_EMPTY_NOTICE = 'Nichts zum Wiederholen.';

/**
 * Ziel für globales Undo/Redo: das zuletzt selbst bediente Plugin, sofern es
 * aktuell gehalten bzw. per gültiger Delegation gesteuert wird; sonst das
 * einzige gesteuerte Plugin. Keine eigene Autorität – der Server prüft erneut.
 */
export function resolveUndoTarget(
  lastUsed: string | null,
  plugins: readonly string[],
  isController: (pluginId: string) => boolean,
): { pluginId: string } | { notice: string } {
  if (lastUsed && plugins.includes(lastUsed) && isController(lastUsed)) return { pluginId: lastUsed };
  const controlled = plugins.filter((id) => isController(id));
  if (controlled.length === 1) return { pluginId: controlled[0] };
  return { notice: controlled.length === 0 ? UNDO_NO_TARGET_NOTICE : UNDO_AMBIGUOUS_NOTICE };
}

export interface PluginUndoDeps {
  lastUsed: () => string | null;
  plugins: readonly string[];
  isController: (pluginId: string) => boolean;
  /** Hat der Server-Verlauf (Zusammenfassung) einen Schritt? */
  hasStep: (pluginId: string, kind: 'undo' | 'redo') => boolean;
  /** Eigene, noch nicht gesendete Änderung zuerst senden (kein neues Schreiben). */
  flush: (pluginId: string) => void;
  send: (pluginId: string, kind: 'undo' | 'redo') => void;
  notify: (msg: string) => void;
}

/** Führt globales Undo/Redo über den bestehenden Server-Verlauf aus. */
export function runPluginUndo(kind: 'undo' | 'redo', d: PluginUndoDeps): ShortcutResult {
  const t = resolveUndoTarget(d.lastUsed(), d.plugins, d.isController);
  if ('notice' in t) { d.notify(t.notice); return 'done'; }
  if (!d.hasStep(t.pluginId, kind)) { d.notify(kind === 'undo' ? UNDO_EMPTY_NOTICE : REDO_EMPTY_NOTICE); return 'done'; }
  d.flush(t.pluginId);
  d.send(t.pluginId, kind);
  return 'done';
}

/** Rack-Zeile (`#rack-<id>`) eines DOM-Ziels → Plugin-ID. */
export function rackPluginIdOf(target: unknown): string | null {
  const el = target as { closest?: (s: string) => { id?: unknown } | null } | null;
  if (!el || typeof el.closest !== 'function') return null;
  const row = el.closest('[id^="rack-"]');
  const id = row && typeof row.id === 'string' ? row.id.slice(5) : '';
  return id || null;
}
