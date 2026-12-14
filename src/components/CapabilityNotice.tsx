import { useMemo } from 'react';
import { capabilityNotices, detectCapabilities } from '../core/platform/capabilities';

/**
 * Kompakter, immer sichtbarer Hinweis auf fehlende Browserfunktionen (TODO K2).
 * Ohne fehlende Funktion wird nichts gerendert. Kein Speichern, kein Wegklicken.
 */
export function CapabilityNotice() {
  const notices = useMemo(() => capabilityNotices(detectCapabilities()), []);
  if (notices.length === 0) return null;
  return (
    <ul
      role="status"
      aria-label="Browser-Einschränkungen"
      data-testid="capability-notice"
      className="text-[11px] leading-tight text-amber-300 bg-amber-950/60 border border-amber-700/60 rounded px-2 py-1 m-0 list-none"
    >
      {notices.map((n) => (
        <li key={n.id} data-capability={n.id}>⚠ {n.message}</li>
      ))}
    </ul>
  );
}
