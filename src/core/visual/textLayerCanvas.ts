/**
 * audioMONASTRY · VisualMONK – V8.6 Zeichnen der Text-/Logo-Ebene in ein 2D-Canvas
 * ================================================================================
 * Läuft nur bei Inhaltswechsel (`TextFrame.revision`), nicht pro Frame. Das Ergebnis wird als Textur über
 * `MediaFxRenderer.setOverlay` hochgeladen; die Deckkraft kommt je Frame aus dem `TextLayerController`.
 */
import { layoutText, type TextFrame } from './textLayer';

type Ctx2D = Pick<CanvasRenderingContext2D, 'clearRect' | 'fillText' | 'strokeText' | 'drawImage' | 'save' | 'restore'> & {
  font: string; textAlign: CanvasTextAlign; textBaseline: CanvasTextBaseline; fillStyle: string | CanvasGradient | CanvasPattern;
  strokeStyle: string | CanvasGradient | CanvasPattern; lineWidth: number; lineJoin: CanvasLineJoin;
};

const css = (c: readonly [number, number, number]) =>
  `rgb(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)})`;

/** Zeichnet Text und Logo für `frame` auf eine Fläche `width × height` (transparent, keine Vollfläche). */
export function drawTextLayer(
  ctx: Ctx2D,
  width: number,
  height: number,
  frame: TextFrame,
  logo: { img: CanvasImageSource; width: number; height: number } | null,
  accent: readonly [number, number, number] = [1, 1, 1],
): void {
  ctx.clearRect(0, 0, width, height);
  const box = layoutText(frame, width, height);
  ctx.save();
  if (box.logoBox && logo && logo.width > 0 && logo.height > 0) {
    const scale = Math.min(box.logoBox.w / logo.width, box.logoBox.h / logo.height);
    const w = logo.width * scale;
    const h = logo.height * scale;
    const x = box.align === 'right' ? box.logoBox.x + box.logoBox.w - w : box.align === 'center' ? box.logoBox.x + (box.logoBox.w - w) / 2 : box.logoBox.x;
    ctx.drawImage(logo.img, x, box.logoBox.y, w, h);
  }
  ctx.font = `600 ${box.fontPx}px sans-serif`;
  ctx.textAlign = box.align;
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.lineWidth = Math.max(2, box.fontPx * 0.12);
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  const startY = box.y + (box.logoBox ? box.logoBox.h + Math.round(box.fontPx * 0.4) : 0);
  box.lines.forEach((line, i) => {
    const y = startY + i * Math.round(box.fontPx * 1.25);
    ctx.strokeText(line, box.x, y);
    // Titel weiß, Künstler in der Palettenfarbe (aufgehellt) – lesbar auf jedem Bild.
    ctx.fillStyle = box.lines.length > 1 && i === 0 ? css([0.55 + 0.45 * accent[0], 0.55 + 0.45 * accent[1], 0.55 + 0.45 * accent[2]]) : '#ffffff';
    ctx.fillText(line, box.x, y);
  });
  ctx.restore();
}
