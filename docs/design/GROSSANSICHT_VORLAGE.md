# Vorlage: Großansicht für ein Plugin

Muster ist drumsamplerMONK (`src/components/DrumBigView.tsx`). Diese Datei beschreibt, wie
Großansichten im gleichen Stil gebaut und geändert werden. Verbindliche Regeln und der Stand stehen in
`docs/UI_SPEC.md`, Abschnitt „Großansicht“.

## 1. Wofür sie da ist

Die Großansicht ist zum **Spielen**, die Studio-Ansicht zum **Einrichten**. Sie zeigt das, was man live mit
den Fingern braucht, auf einem Bildschirm und ohne Scrollen. Alles andere bleibt im Studio.

Drei Fragen vor dem Bau:

1. Was fasst man in einer laufenden Session alle paar Sekunden an? Das bekommt die größte Fläche.
2. Was stellt man pro Titel ein- oder zweimal um? Das kommt in die Musterzeile oder die rechte Spalte.
3. Was ist Einrichtung, Anzeige oder Text? Das bleibt im Studio.

Braucht ein Plugin auf Frage 1 keine Antwort, bekommt es keine Großansicht.

## 2. Aufbau

Handy und Tablet zeigen denselben Aufbau, nur größer oder kleiner. Gebaut wird für quer.

```
┌ ‹ Studio │ DJ │ drumsampler        132 BPM   Kit ▾  SYNC  ▶  ■ ┐  Kopf
├────────────────────────────────────────────────────┬──────────┤
│  Spielfläche: Pads, Tasten, XY-Feld (2 Reihen)       │ Regler   │
├────────────────────────────────────────────────────┤ Schalter │
│  Musterzeile: Vorlagen · Leeren · ↶ ↷ … Auswahl      │ Schalter │
├────────────────────────────────────────────────────┤ Schalter │
│  Ablauf: Steps, Takes, Szenen (2 Reihen)             │          │
└────────────────────────────────────────────────────┴──────────┘
```

| Bereich | Klasse | Inhalt | Grenze |
| --- | --- | --- | --- |
| Kopf links | `bv-tabs` (kommt vom Rahmen) | zurück, eigene Plugins | nichts ergänzen |
| Kopf rechts | `tools` am `BigViewFrame` | Status, Klangauswahl, SYNC, ▶, ■ | höchstens fünf Teile |
| Spielfläche | `bv-pads` | die Haupttasten | zwei Reihen |
| Musterzeile | `bv-row` | kurze Befehle, Undo/Redo, Umschalter | eine Zeile, ein Wort je Taste |
| Ablauf | `bv-steps` | bis zu 16 Tasten | mehr auf Seiten verteilen („1–16“, „17–32“) |
| Rechte Spalte | `bv-side` | ein Regler, drei Schalter | vier Teile |

Ein Plugin ohne Ablauf lässt den Bereich weg und gibt den Platz der Spielfläche.
Hochkant ordnet CSS dieselben Teile untereinander an; dort darf gescrollt werden.

## 3. Maße, Farben, Schrift

| Was | Handy | ab 1000 × 600 px |
| --- | --- | --- |
| Tastenhöhe `--th` | 44 px | 56 px |
| Abstand `--g` | 8 px | 12 px |
| Schrift Taste | 14 px | 17 px |
| Schrift Pad / Step | 14 / 17 px | 19 / 23 px |
| Rechte Spalte | 104 px | 140 px |

- Kein Ziel unter 44 × 44 px. Ausnahmen: die Musterzeile unter 760 px Breite (40 × 44 px) und dort
  bzw. hochkant die schwarzen Tasten der Klaviatur.
- `--c` ist die Modulfarbe und kommt vom Rahmen. Gefüllt mit `--c` heißt: an oder ausgewählt. Schrift darauf `#06101c`.
- Eigene Farben je Taste nur mit Bedeutung (Klangart `--pc`, Schrittgruppe `--sc`), dieselben wie im Studio.
- Ausgewähltes Pad: weißer Rand, 3 px. Laufender Schritt: weißer Umriss, 3 px. Rot nur für Stopp.
- Schrift `--f-disp`, normale Schreibweise („Clear“, nicht „CLEAR“). Keine Zusatzzeilen in Tasten, keine
  Tastenkürzel, keine Anzeigen, die man nicht bedienen kann. Status höchstens als kurzer Text im Kopf.

## 4. Verhalten

- **Klang beim Berühren.** Was einen Ton auslöst, reagiert auf `onPointerDown`, damit nichts nachhängt und
  zwei Finger gleichzeitig gehen. `onClick` nur bei `e.detail === 0` (Tastatur, Screenreader).
- **Schalter beim Loslassen** (`onClick`), damit ein Verrutschen nichts verstellt.
- **Ein Stand.** Die Großansicht hat keinen eigenen Zustand außer reiner Anzeige (z. B. die Seite). Sie bekommt
  Werte und Funktionen vom Terminal; beide Ansichten ändern dasselbe. Undo greift dadurch von selbst.
- **Rechte wie im Studio.** `disabled={lockedByOther}` an jedem Bedienelement. Wer das Plugin verliert, landet
  automatisch im Studio.
- **Zustand für Screenreader** nur über `aria-pressed`, nie zusätzlich im Namen („Step 5“, nicht „Step 5 an“).
  Gruppen bekommen `role="group"` und einen Namen, Symboltasten ein `aria-label`.
- Audio-Engine, DSP und Session-Protokoll bleiben unberührt.

## 5. So wird ein Plugin umgebaut

1. `src/hooks/useBigView.ts`: ID in `BIG_VIEW_PLUGINS` eintragen (Reihenfolge wie im Rack).
2. „⤢ Groß“ in der Zeile, der Handy-Knopf und die Reiter kommen dann von selbst (`src/components/BigView.tsx`).
3. Neue Datei `src/components/<Name>BigView.tsx`:

   ```tsx
   export function BeispielBigView(p: Props) {
     return (
       <BigViewFrame id="beispiel" name="beispielMONK" tools={<>{/* Status, Auswahl, SYNC, ▶, ■ */}</>}>
         <div className="bv-body">
           <div className="bv-pads" role="group" aria-label="Sounds" style={{ ['--n' as string]: spalten }}>…</div>
           <div className="bv-row" role="group" aria-label="Muster">… <UndoRedoControls pluginId="beispiel" /> <span className="bv-gap" /> …</div>
           <div className="bv-steps" role="group" aria-label="Steps">…</div>
           <div className="bv-side" role="group" aria-label="Klang">…</div>
         </div>
       </BigViewFrame>
     );
   }
   ```

4. Im Terminal: `useBigView().current === '<id>'` prüfen und die Ansicht mit den vorhandenen Werten und
   Funktionen rendern. Doppelte Logik vorher in eine gemeinsame Funktion ziehen (Muster: `pressStep`).
5. Bausteine aus `src/components/BigViewParts.tsx`: `BvTransport` (SYNC, ▶, ■), `BvToggle`, `onTouch` (Klang beim
   Berühren), `BvKeys` (Klaviatur oder 16 Pads). Plugins ohne Wiedergabe lassen `BvTransport` weg.
6. Vorhandene `bv-`-Klassen benutzen. Neue nur, wenn das Plugin eine andere Spielfläche braucht, im Block
   „Großansicht“ in `src/styles/amDesign.css`. Ohne Ablauf `bv-noflow`, ohne rechte Spalte `bv-wide` am `bv-body`.

## 6. Aufteilung je Plugin

| Plugin | Große Fläche | Zeile und Spalte | Bleibt im Studio |
| --- | --- | --- | --- |
| recordMONK | Aufnahme/Stopp, Wellenform, letzte vier Takes | Quelle, Vorzähler, Pegel, Punch, letzte 60 s, Stems | Format, Export, Lanes, Punch-Bereich |
| dropMONK | Drop-Pads bzw. Von/Nach-Titel | Kategorie, Modus, Quantisierung, Länge, Loop, „An DJ“ | Beschreibung, Verlauf, Vorschläge |
| instruMONK | Klaviatur oder Pads | Instrument, Oktave | Suche, Kategorien, weitere Spielansichten |
| syntisamplerMONK | Klaviatur (Synth) oder Pads (Sample, MPC), Steps | Bereich, Bank/Oktave, wichtigste Klangregler | FM-Editor, Schichten, Slices |
| effectMONK | XY-Feld (Feedback, Wet) | Charakter, Rate, Depth | – |
| spatialMONK | Raum mit ziehbaren Quellen, vier Effekt-Tasten | Quelle, Ausgabe, Im Raum, Bahn aufnehmen/abspielen | Raum-Konfiguration, Solo-Lautsprecher, Textbefehl |
| stemMONK | Stems als große Tasten | Datei, Trennen, Alle, Warp | Trennweg, Ziel-Tonart |
| song, voice, sound, biblio, eq, dsp, master | keine | – | alles |

## 7. Fertig, wenn

- [ ] quer bei 932 × 430, 852 × 393 und 1180 × 820 ohne Scrollen, jedes Ziel ab 44 px
- [ ] 667 × 375 und hochkant (393 × 852, 820 × 1180) bedienbar, nichts abgeschnitten
- [ ] Änderung in der Großansicht steht danach im Studio und umgekehrt
- [ ] Wechsel zur DJ-Ansicht und „‹ Studio“ funktionieren, auch wenn das Plugin zugeklappt war
- [ ] Übernahme durch den DJ bei offener Großansicht: Dialog bedienbar, danach zurück im Studio
- [ ] Unit-Test nach `tests/drumBigView.test.tsx`, Browser-Test nach dem Block „Großansicht“ in `tests/e2e/formats.spec.ts`
- [ ] `npm run verify`, `docs/UI_SPEC.md` (Zeile „Stand“) und `TODO.md` nachgezogen
- [ ] auf einem echten Handy und Tablet ausprobiert
