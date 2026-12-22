import { useEffect, useState } from 'react';

/** Rechtslinks nur, wenn der Server die Seiten anbietet (im Privatmodus nicht). Bei Unklarheit sichtbar. */
export function LegalLinks({ linkClassName, separatorClassName, trailing = false }: { linkClassName: string; separatorClassName?: string; trailing?: boolean }) {
  const [shown, setShown] = useState(true);
  useEffect(() => {
    let active = true;
    fetch('/api/health')
      .then((r) => r.json())
      .then((health: { privateMode?: unknown }) => { if (active && health.privateMode === true) setShown(false); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);
  if (!shown) return null;
  const dot = <span className={separatorClassName} aria-hidden="true">·</span>;
  return (
    <>
      <a href="/impressum" target="_blank" rel="noopener noreferrer" className={linkClassName}>Impressum</a>
      {dot}
      <a href="/datenschutz" target="_blank" rel="noopener noreferrer" className={linkClassName}>Datenschutz</a>
      {trailing ? dot : null}
    </>
  );
}
