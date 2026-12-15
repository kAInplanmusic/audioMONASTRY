/**
 * TODO J2: Frame-Marke im Audio-Thread (Punch-out).
 *
 * Der Main-Thread setzt einen hörbaren Kontext-Frame (Message-Handler); der
 * v2SinkProcessor prüft je Block, ob der Frame erreicht ist, und meldet ihn
 * genau einmal (wie die Count-in-Eins). Kein Timer, keine Allokation.
 */
export class FrameMark {
  private target = -1;
  /** Zuletzt ausgelöster Ziel-Frame (für die Meldung). */
  firedFrame = -1;

  arm(frame: number): void {
    this.target = Number.isFinite(frame) && frame >= 0 ? frame : -1;
  }

  cancel(): void { this.target = -1; }

  get armed(): boolean { return this.target >= 0; }

  /** true genau einmal, sobald der Block [blockStart, blockStart + length) den Ziel-Frame erreicht hat. */
  due(blockStart: number, length: number): boolean {
    if (this.target < 0 || blockStart + length <= this.target) return false;
    this.firedFrame = this.target;
    this.target = -1;
    return true;
  }
}
