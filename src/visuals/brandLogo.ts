/**
 * audioMONASTRY · Logo der Text-/Logo-Ebene (V8.6)
 * ================================================
 * Das App-Logo ist ein quadratisches Bild mit schwarzem Grund; auf der Leinwand erscheint nur das runde Emblem.
 * Einmal geladen und klein gerechnet, dann für Browser-Szene und Pod (als data-URI) gleich.
 */
const SIZE = 256;

let canvas: HTMLCanvasElement | null = null;
let loading: Promise<void> | null = null;

export function loadBrandLogo(): Promise<void> {
  if (typeof document === 'undefined') return Promise.resolve();
  return (loading ??= new Promise<void>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = SIZE;
      c.height = SIZE;
      const g = c.getContext('2d');
      if (g) {
        g.beginPath();
        g.arc(SIZE / 2, SIZE / 2, SIZE * 0.475, 0, Math.PI * 2);
        g.clip();
        g.drawImage(img, 0, 0, SIZE, SIZE);
        canvas = c;
      }
      resolve();
    };
    // Ohne Logo bleibt es bei Künstler und Titel.
    img.onerror = () => { loading = null; resolve(); };
    img.src = '/logo.png';
  }));
}

/** Für `drawTextLayer`; null, solange nichts geladen ist. */
export const brandLogo = (): { img: HTMLCanvasElement; width: number; height: number } | null =>
  (canvas ? { img: canvas, width: SIZE, height: SIZE } : null);

/** Für den Pod (`track.logoSrc`). */
export const brandLogoDataUrl = (): string | undefined => canvas?.toDataURL('image/webp', 0.85);
