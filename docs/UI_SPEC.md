# audioMONASTRY – Oberflächen-Spezifikation

Stand: 2026-10-06 · Sichtbare Vorlage: `docs/design/audioMONASTRY-design.html` · Modulliste: die 16 aus der README · Kurzfassung für Agenten: `.agents/skills/ui-spec/SKILL.md`

## Aufbau (von oben nach unten)

1. **Kopf** – fest für alle. Logo, 16 Modul-Icons, Nutzerleiste (4/4), Einstellungen.
2. **Mastergraph** – fest für alle, kein Plugin. Nur Ansicht, keine Buttons: Wellenform des Ausgangs, Zeit, Takt, BPM, Tonart, Lautheit, L/R-Pegel.
3. **mixerMONK** – steht immer oben. Bei genau einem Nutzer immer offen, nicht schließbar. Nur der Halter kann ihn übergeben. Es gibt keine Anfrage.
4. **Die 15 anderen Plugins** – nacheinander in der Kopfreihenfolge (`plugins/registry.ts`):
   drop, song, effect, syntisampler, drumsampler, instru, biblio, voice, sound, stem, spatial, eq, dsp, master, record.
5. **Fuß** – fest für alle: perforMONK, aiMONK.

**Bildschirm ≠ Signalweg (Betreiber 2026-10-06).** Die lineare Reihenfolge
Quellen → Mixer → Nachbearbeitung → Recorder gilt **nur für die Verkabelung**
(Signalgraph, siehe „Signalkette“ unten). Auf dem Bildschirm steht der Mixer oben,
die übrigen Plugins folgen in der Kopfreihenfolge. Der Mixer zeigt den Signalweg
als eigene Leiste („Signalweg“), damit beides sichtbar bleibt.

## Aufbau (Betreiber 2026-10-07) – verbindlich

Vorlage: `public/uidesign/uiübersichtapp.jpg` (ganze App), `uimixerMONKdigital.png`,
`uimixerMONKechtbild.PNG`, `uimixercontroller1–3.jpg` (Mixer und Controller).

- **Kopf:** Logo · 16 Plugin-Symbole in **2 Reihen à 8**, jedes in seiner Modulfarbe
  (die Farbe trägt auch das Modul) · Nutzer-Anzeige (wer ist da, n/4) mit direkt
  angesetztem **Menü-/Einstellknopf** · **Visuals an/aus** (nur Mixer-Halter, gilt für
  die Session). Kein Stream-Knopf (Main ist immer an), kein Zwischenspeicher-Knopf im Kopf
  (Zwischenspeicher, Clipboard, Ausgänge, Vollbild, Einstellungen liegen im Menü).
- **Fest, nicht schließbar, nicht verschiebbar, nicht klebend:** oben mastergraphMONK;
  unten nach dem Rack aiMONK, dann perforMONK – für alle sichtbar.
- **Rack:** mixerMONK, dann die 15 Plugins in Kopfreihenfolge. Eingeklappt einzeilig:
  Name, Halter, Aus/An/KI, SYNC, Mini-Pegel, ▶/■ (Session, nur Halter), Aufklapp-Pfeil.
  Aufgeklappt nur so groß wie nötig. Mehrere dürfen gleichzeitig offen sein.
- **mixerMONK:** 8 Kanäle in 2 Bänken (A 1–4 / B 5–8), jeder Kanal mit ▶ und SYNC.
  Controller links/rechts ein-/ausblendbar (0–2), Skins **CDJ · Pads · Bibliothek**
  (auch zweimal derselbe). Nicht übernommen: Effekt-Tabelle, Szenen, Booth/Kopfhörer/Mic.
- KI-Eingaben stehen nur im aiMONK, nicht in den Plugins.

## Formate (Betreiber 2026-10-06): gleiche Kopie, nur in klein

„Jedes Gerät gleiche Kopie, nur in klein." Es gibt **keine** eigenen Handy- oder Pad-Ansichten des Studios.
Einzige Ausnahme ist die Großansicht (nächster Abschnitt).

- Handy und Pad zeichnen die Oberfläche in der **Referenzbreite 1440 px**; der Browser verkleinert sie auf
  den Bildschirm (Viewport-Angabe `width=1440`). Zoomen mit zwei Fingern bleibt möglich.
- Der PC/Laptop zeigt dieselbe Oberfläche in seiner Fensterbreite.
- Keine Sonderregeln mehr nach Höhe (früher „short-landscape“) oder Zeigerart (früher größere Touch-Flächen) –
  sonst wäre die Kopie nicht dieselbe.
- Erkannt wird das Gerät weiter automatisch (`src/core/ui/deviceLayout.ts`): für die Ausgänge-Übersicht
  (echte Bildschirmauflösung) und fürs Vollbild.
- **Vollbild** (Handy quer, Pad quer): beim ersten Tippen angefordert. Ignoriert der Browser im Vollbild die
  Viewport-Angabe (Chromium tut das, gemessen), verlässt die App das Vollbild sofort wieder – die gleiche
  Kopie geht vor – und weist auf die **Home-Bildschirm-App** hin (Manifest `display: fullscreen`), die
  ohne Browserleisten läuft.
- Prüfung: `tests/deviceLayout.test.ts`, `tests/e2e/formats.spec.ts` (alle vier Formate zeichnen 1440 px,
  Mixer und Kopf gleich wie am PC, kein waagerechter Überlauf, Drehen).

## Großansicht (Betreiber 2026-12-30): eigenes Plugin im Vollbild

Die meisten Sessions werden per Tablet oder großem Handy quer gesteuert. Das Studio mit allen Plugins
untereinander bleibt auf jedem Gerät die Standardansicht; zusätzlich füllt ein eigenes Plugin den Bildschirm.

- Öffnen: „⤢ Groß“ in der Plugin-Zeile (nur Handy und Pad) oder am Handy der große Knopf unten.
- Leiste oben: „‹ Studio“ zurück, daneben die eigenen Plugins zum Umschalten. mixerMONK groß = DJ-Ansicht.
- Eine Oberfläche für Handy und Pad, für quer gebaut, hochkant nutzbar. Ziele ab 44 px, quer ohne Scrollen
  (nur sehr kleine Handys unterschreiten in der Musterzeile die Breite).
- Nur eine zweite Ansicht auf denselben Stand: Rechte, Sperren, Undo und Ton sind unverändert. Wer das Plugin
  verliert, landet wieder im Studio.
- Stand: mixerMONK (DJ-Ansicht), dropMONK, effectMONK, syntisamplerMONK, drumsamplerMONK, instruMONK, stemMONK, spatialMONK und
  recordMONK. Selten live bediente Plugins (song, voice, sound, biblio, eq, dsp, master) haben keine. Bauweise:
  [`design/GROSSANSICHT_VORLAGE.md`](design/GROSSANSICHT_VORLAGE.md).

## Nichts auf den Geräten (Betreiber 2026-10-06)

„NICHTS wird auf den Geräten der Nutzer gespeichert. Keine Sounds, keine Audio, nichts."

- Kein localStorage, sessionStorage, keine Browser-Datenbank (IndexedDB), keine Dateien im Gerät (OPFS).
- Studio-Daten (Presets, Favoriten, Autoload, Mappings, Stream-Einstellung, Scratchpad …) liegen im
  **Studio-Speicher der Session auf dem Server**: beim Start vorgeladen (`GET /api/store`), geschrieben über
  den Socket (`store-set`/`store-remove`), Änderungen anderer Geräte kommen live zurück (`store-update`).
  Adapter: `src/utils/storage.ts`, Abgleich: `src/utils/studioStoreSync.ts`.
- Nur im Arbeitsspeicher (weg nach Neuladen): Protokolle, Zwischenspeicher, gewählter Audio-Eingang,
  Name/Farbe/Kennung des Fensters (`MEMORY_ONLY_KEYS`). Neues Laden = neuer Platz in der Session.
- Audio (Samples, Aufnahmen, Stems, Stimmen) geht immer auf den Server (Cloud-Speicher, sonst
  `data/uploads` am Server, ausgeliefert ohne Cache). Schlägt das Hochladen fehl, steht „NICHT gespeichert“ dran.
- Alte Gerätedaten werden beim ersten Start einmal auf den Server übernommen und danach vom Gerät gelöscht.
- Prüfung: `tests/storageRecovery.test.ts`, `tests/e2e/noDeviceStorage.spec.ts`.

## Session-Ausgänge (Betreiber 2026-10-06)

„1–4 Nutzer, die die UI gestreamt bekommen, ein Main-Ausgang Sound und ein Main-Ausgang Visuals."

| Platz | Gerät | Was es bekommt | Meldet |
|---|---|---|---|
| UI 1–4 | Session-Nutzer (Handy, Pad, PC) | die gespiegelte UI, jeder im **eigenen Format und eigener Auflösung** (siehe Formate) | Format + Auflösung |
| MAIN AUDIO | genau ein Gerät: `/master-out` (über Internet oder LAN) | Main-Ton | Zustand, Abtastrate, Kanäle |
| MAIN VISUALS | genau ein Gerät: `/visual-out` (über Internet oder LAN) | Visual-Stream in **eigener Auflösung** | Zustand, Bildschirm, ankommender Stream |

- Die Main-Ausgänge zählen nicht zu den 4 Nutzern.
- Jedes Gerät meldet sich selbst (`endpoint-report`); die Art bestimmt der Server aus dem Modus des
  Sockets – ein Nutzer kann sich nicht als Beamer ausgeben. Die Liste (`session-endpoints`) geht an alle.
- Genau ein Gerät je Main-Ausgang (Betreiber 2026-10-06): Das erste Gerät hält die Adresse, jedes weitere
  wird vom Server abgewiesen und zeigt „Der Main-Ausgang … ist schon auf einem anderen Gerät geöffnet“.
  Schließt das erste Gerät die Seite, ist die Adresse wieder frei.
- Knopf **AUSGÄNGE** im Kopf (in jedem Format): Zähler `n/4` und je ein Punkt für Ton und Bild;
  das Fenster zeigt die 6 Plätze mit Zustand und Auflösung sowie die Andock-URLs.
- Code: `src/core/session/sessionEndpoints.ts`, `src/hooks/useSessionEndpoints.ts`,
  `src/components/OutputsPanel.tsx`; Prüfung: `tests/sessionEndpoints.test.ts`, `tests/e2e/sessionOutputs.spec.ts`.

## Beständige Plugins (Betreiber 2026-10-06)

„Wenn User 3 aus dem EQ rausgeht und User 4 rein, muss die Einstellung bleiben – für alle Plugins. So kann
man switchen oder jemand anders kurz übernehmen lassen."

- **Nicht gehaltene Plugins** sind für alle eingeklappt und zeigen nur, ob und von wem sie gehalten werden.
- **Der Stand jedes Plugins liegt auf dem Server** (in der Session, mit ihr gesichert – übersteht Neuladen und
  Server-Neustart). Schreiben darf nur der Halter.
- Ändern: kurz entprellt (250 ms) an den Server. **Verlassen** (ON → OFF, Mixer übergeben, Seite schließen):
  sofort. Der Server verteilt jeden Stand; wer das Plugin als Nächstes holt, **startet genau damit** – in der
  Oberfläche und in der Audio-Engine.
- Mixer: Er ist bei allen geladen; der Stand greift im Moment der **Übernahme**.
- Gespeichert werden Einstellungen, keine Audiodaten: geladene Titel, aufgenommene Pad-Klänge und Takes
  bleiben auf dem Gerät und gehören in die Bibliothek.
- Umgestellt: mixer, eq, dsp, effect, master, spatial, drumsampler, syntisampler (Bereiche mpc/sampler/synth),
  instru, song, voice, stem, record. Ohne Einstellungen: drop, sound (nur Anzeige), biblio (Suche).
- Code: `src/core/session/pluginSettingsSync.ts`, `src/utils/pluginSettings.ts`,
  `AuthoritativeSession.setPluginSettings`; Prüfung: `tests/pluginSettings.test.ts`, `tests/e2e/pluginPersistence.spec.ts`.

## Stream-Auflösung (Betreiber 2026-10-06)

„Ein eigener Stream kann eine eigene Auflösung haben." Die Auflösung eines Ausgabe-Streams ist
**unabhängig vom Format des Senders** (Handy/Pad/PC). Umgesetzt für den Visual-Stream an den
Beamer (Ghostuser 6, `/visual-out`):

- Der Beamer meldet seinen Bildschirm als Session-Ausgang (`endpoint-report` → Server prüft → `session-endpoints`, siehe unten).
- Im Visual-Overlay wählt der Sender **Auflösung** und **FPS**:
  Auto (Beamer) · 720p · 1080p · 1440p · 4K · Hochkant 9:16 (1080×1920) · Quadrat 1:1 · 30/60 fps.
- **Auto** übernimmt Seitenverhältnis und Auflösung des Beamers, höchstens 1080p-Pixelmenge
  (ein Handy rendert nicht ungefragt 4K); ohne Beamer 1920×1080. 1440p/4K nur als ausdrückliche Wahl.
- Die Zeichenfläche hat genau die Stream-Größe; der Sender sieht sie eingepasst (Letterbox).
  Auflösung lässt sich live wechseln, die Bildrate vor dem Start.
- Der Beamer zeigt unten Bildschirm- und ankommende Stream-Auflösung.
- Code: `src/core/visual/streamResolution.ts`, `src/hooks/useStreamResolution.ts`;
  Prüfung: `tests/streamResolution.test.ts`, `tests/e2e/streamResolution.spec.ts`.

## Mixer (Entwurf 2026-10-06)

- 8 Kanäle, sichtbar in **zwei Bänken à 4** (farbiger Umschalter A = Kanal 1–4, B = Kanal 5–8). Die unsichtbare Bank läuft weiter.
- Die Kanäle mischen nur Titel (Betreiber 2026-12-30). Die acht Quell-Plugins stehen in der Leiste **„Plugins“** darunter: Name, Halter, **Übernehmen / Im Main**, eigener Pegel. Übernommen = hörbar, egal wie die Kanäle stehen; Eigenes des DJ ist gleich übernommen.
- Pro Kanal von oben: Trim, Hi/Mid/Low (Kill bei −26 dB), Color-Filter (links Tiefpass, rechts Hochpass), Send, CUE/M/S, Pegel + **ein senkrechter Fader**, Crossfader-Zuweisung **A / THRU / B**, **▶ / ■**.
- **Nur der Mixer-Halter bringt Ton auf Main:** Titel mit ▶ im Kanal, Plugins mit „Übernehmen“. Ohne Titel ist ▶ gesperrt, ein ausgeschaltetes Plugin lässt sich nicht übernehmen; KI-gesteuerte Plugins bleiben KI-gesteuert.
- Rechts daneben: 4 Effekt-Returns (A Hall, B Delay, C Chorus, D Drive) mit eigenem Fader, dann der Master-Bereich (Master, Booth, Kopfhörer Cue/Mix und Pegel, Limiter-Anzeige).
- Darunter: **ein waagerechter Crossfader A ↔ B** mit Kurve Weich/Hart, 16 Pads (8 Drops, 8 Drum-Sounds), 3 Makros (Filter, FX-Anteil, Build-up), 8 Szenen.
- Wer den Mixer nicht hält, sieht ihn eingeklappt mit Name des Halters und 8 kleinen Pegeln.
- Pult nach Betreiber-Vorlage (2026-10-06): links Tastenleiste (EQ/DYN/FX/PAN/REC springen zum Plugin, FX LOCK, MIX LOCK = Übergabe), Deck mit Anzeige des gewählten Kanals, CUE/LOOP/SYNC und Jogwheel (Nudge), A/B-Taste = Bank; Master-Zug (High, Low, Gain, Fader); 4 Kanäle; rechts Effekt-Tabelle (An, Amount, Time, Feedback, Mix), 16 Trigger-Pads mit 4 Seiten (Drops, Drums, Akkord, Vox), Makro 1–3, Reihe „Mixer“ (Kanal aufs Deck, EDIT) und „Szene“ 1–8 mit SAVE; unten Crossfader A–B und Bankpegel I/II.

## SYNC gegen Main (Betreiber 2026-10-06)

Jedes Plugin, das etwas abspielt oder erzeugt und abspielt (drop, song, syntisampler, drumsampler, instru, voice, sound, stem), hat eine SYNC-Taste in der Kopfzeile (Standard an). SYNC an: Start auf dem nächsten Main-Takt, Pattern taktgleich mit Main, Tempo/Tonart von Main, Stems gewarpt, Pads quantisiert. SYNC aus: sofortiger Start, eigene Zählung. Der Mixer-Kanal zeigt den Zustand, das Deck schaltet ihn für den gewählten Kanal. Details für die v2-Verkabelung: `docs/design/V2_UI_VERKABELUNG.md`.

## Plugin-Streifen (Entwurf 2026-10-06)

- Kopfzeile: Nummer (Kopfreihenfolge 01–16), Name in Modulfarbe, Modus-Anzeige Aus/An/KI, Schloss, Halter, Vorbild-Gerät, L/R-Pegel, rechts der Modus-Button.
- drumsamplerMONK hat vier Ansichten: Raster (8 × 16), Pads (Drive, Crush, Low Cut, High Cut), Smart Drums (Laut/Leise × Einfach/Komplex) und Kit (gezeichnetes Studio- bzw. chinesisches Set). Fünf Kits.
- instruMONK wählt die Spielfläche nach Instrumentengruppe: Tastatur (Tasten, Blech, Holz, Perkussion, Weitere), Streicher (Violine/Viola/Cello/Kontrabass, gleitende Töne), Gitarre (Griffbrett, Chorus- und Echo-Pedal), Bass. Akkordstreifen und Autoplay 1–4 wie Smart Instruments.
- Die Spielflächen sind selbst gezeichnet; die Bilder in `public/instruMONK` stammen aus GarageBand und gehören nicht ins Produkt.

### Neue Rack-Komponenten (2026-10-25) — vollständige Engine-Verkabelung
Alle neuen Rack-Module liegen in `src/components/am/` und werden in `renderRackContent` (App.tsx) lazy geladen:

| Plugin-ID | Komponente | Haupt-Features | Engine-API |
|---|---|---|---|
| `effect` | `EffectRack.tsx` | Eine Karte: fünf Charaktere (Slap/Delay/Chorus/Phaser/Wash) und die vier Parameter Wet, Feedback, Rate, Depth des Send-Effekts, FX-Lock | Session `effect.backendMain` → Backend-Main und Monitor (`EFFECT_SEND_PARAMS`) |
| `eq` | `EqRack.tsx` → `EQPluginTerminal.tsx` | 10-Band-Para-EQ (einzige Bandquelle `shared/eqBands.ts`), Hinweis „umgangen“, solange der EQ von masterMONK an ist, Kanalmodus je Band S/M/Si/L/R (Stereo/Mid/Side/Links/Rechts, Standard Stereo, nur Halter; Settings `channels`, Rechnung `shared/eqMath.ts` auf allen Pfaden), A/B-Vergleich (trägt Typ, Steilheit und Kanalmodus), „Import“ fremder Kurven (JSON) mit Sicherheitsstart-Hinweis „Sicherheitsstart: −x dB, bitte bestätigen“ + „bestätigen“ (nur Halter), Settings live über `useLivePluginSettings` | `updateToneShiftEQ` (alle Bänder, Nachricht `master-eq-bands`) |
| `dsp` | `DspRack.tsx` (`DspChain`, `SpeakerOutputPanel`) | Drei Bereiche: „Mastering-Kette“ (Filterliste bis 12 mit Kurve, Sättigung, Multiband, Bus-Kompressor, Stereobild, Limiter), „Lautsprecher-Ausgang“ (Aufbau-Vorlagen, Weichen, Matrix, Laufzeit, FIR, Loudness, eigener Schalter), „Quellen“ (Filter, Saturator, Kompressor, Limiter je Quelle) | Session `dsp.suite` und `dsp.backendMain` → Main, Monitor, Export; `dsp.output` → nur PA-Gerät |
| `spatial` | `SpatialRack.tsx` | X/Y/Z-Pad pro Kanal, Stereo-Breite, Layouts (Kreis/Raster/Frei/Orbit), Pfad-Bewegung (sp.spd), Mini-Übersicht | Spatial-API (Worklet-seitig) |

### Mastergraph-Update (2026-10-25)
- Getrennte L/R-Pegel mit Peak-Hold (aus `mv.peakL/peakR` + `mv.peakHoldL/peakHoldR`)
- LUFS-S (Short-term) + LUFS-M (Momentary) + True Peak in dB
- Alle Werte aus dem V2-Sink-Mess-SAB (`audioEngine.readMeterValues()`), **nicht** doppelt/gefaked
- Code: `src/components/am/StudioMastergraph.tsx`

### MixerDesk: Signalweg-Leiste (V2_UI_VERKABELUNG §1)
Über den Kanalzügen: `biblio → drop → song → drumsampler → syntisampler → instru → voice → sound → stem → mixer → effect → eq → dsp → spatial → master → record → Main Out`. Jede Stufe leuchtet bei `ON`, Klick scrollt zum Modul. Master-Meter L/R getrennt aus `readMeterValues()`.

### Render-Budget der Rack-Module (2026-10-25)
- **EqRack-Analyzer**: Puffer (`Float32Array(64)`) wird EINMAL allokiert; der 50-ms-Interval zeichnet direkt auf das Canvas. **Kein `setState`, kein React-Render** während der Analyzer läuft (vorher: 20 Re-Renders/s + 20 Allokationen/s). Band-Marker kommen aus dem Effekt-Closure, damit Frequenzänderungen ohne Extra-Render sichtbar sind.
- **StudioMastergraph**: ein gebündeltes `Readout`-Objekt statt fünf Einzel-States; Werte werden quantisiert (0,05 s / 0,05 LUFS / 0,001 Peak / 0,005 Pegel) und der State nur gesetzt, wenn sich wirklich etwas geändert hat → **1 bedingtes Update pro Tick statt 5 unbedingte**; bei stehendem Transport ~0 Renders.
- **MixerDesk**: Master-Meter liest `readMeterValues()` (SAB-Read, keine Allokation) direkt im Render.
- Diese Änderungen berühren den Audio-Thread **nicht** — `audit:rt` bleibt bei 19/19 Grenzen.

## Modi der 15 Plugins (ohne Mixer) – Betreiberkorrektur 2026-11-13

| Modus | Bedeutung | Interner Session-State |
|---|---|---|
| Aus | aus, transparenter Bypass; Rack-Aktion sichert Einstellungen und gibt den Lock frei | OFF |
| An | aktiv, manuell durch den Halter bedient | PRO |
| KI-gesteuert | vorhandene pluginbezogene KI-Steuerung, vom Halter autorisiert | AUTO_AI |

- Der Streifen bietet die drei Auswahlknöpfe **Aus / An / KI**. Der zusätzliche Modus-Knopf und Ctrl/Cmd+Ziffer durchlaufen Aus → An → KI → Aus. eqMONK und dspMONK haben nur Aus und An (Betreiber 2026-12-29).
- Schalten, Starten und Stoppen kann nur der Halter; ein freies Plugin wird zuerst übernommen (Betreiber 2026-12-29).
- KI an/aus für die ganze Session steht im Menü, Visuals an/aus im Kopf; beides schaltet nur der Mixer-Halter. „KI aus“ ist der lokale Ersatz.
- Darunter der Startknopf der gemieteten KI-Karten (nur Mixer-Halter, immer mit Rückfrage zu Preis und Guthaben): Stand, Fortschritt „x von 8 bereit“, Ausschalten. Fertige Karten sind schon während des Starts nutzbar; Funktionen, deren Karte noch fehlt, zeigen „lädt noch“.
- Lock-Bestätigung ist kein vierter Betriebsmodus. Neue Aktivierung erfolgt erst nach serverseitiger Bestätigung; Ablehnung/Timeout lässt das Plugin unverändert.
- Fremde Plugins bleiben gesperrt. Nur der mixerMONK-Halter (DJ) darf eine Übernahme anfragen; der Halter kann ablehnen, ohne Antwort übernimmt der DJ nach 5 s (Betreiber 2026-12-21); der Halter kann einmal um 10 s verlängern („Mehr Zeit“, Betreiber 2026-12-30). Keine Mindest-/Höchstzahl pro Nutzer.
- Nur der Halter sieht die Bedienfläche. Er kann seine Ansicht zuklappen; KI-Steuerung bleibt bei autorisiertem Halter gemountet. Andere Browser starten keine zweite Steuerung.
- mixerMONK behält die bestehende Sonderregel: immer aktiv, genau ein serverseitiger Halter, nur explizite Übergabe; Main und Clock werden durch diese UI-Korrektur nicht abschaltbar.
- **aiMONK ist für jeden Nutzer ein festes, dauerhaft offenes Modul unten nach dem Rack. Kein Betriebsmodus, kein An-/Aus-/PRO-Schalter, kein Zuklappen oder Schließen.** Betreiberpräzisierung 2026-11-13: nur ein Text-Eingabefeld; Enter sendet die Anforderung ausdrücklich ab. Keine Transport-/Agent-Schalter und keine periodische aiMONK-Automatik. Dauerhaft sichtbar bedeutet nicht dauerhaft aktiv; keine KI-Ausführung durch Öffnen, Tippen oder Warten.

## Kopf-Icons

- 16 Icons, jedes mit einzigartigem Symbol und einzigartiger Farbe. Die Farbe ist die Modulfarbe im Rack.
- Status nur als Schein hinter dem Icon, nie als Farbwechsel des Icons.
- Gehaltene Module tragen Name und Farbe des Halters auf der oberen Kante (Betreiber 2026-12-30).
- Eigenes Modul: Ring in der eigenen Nutzerfarbe. Der Mixer ist für alle außer dem Halter rot.
- Tippen springt zum Modul.

## Farben

- Hintergrund `#080c14` · Fläche `#101826` · Linie `#1e2a40` · Text `#d9e2f2` · gedämpft `#6f7f9d`
- Modulfarbe: `hsl(i * 22.5 + 11, 72%, 64%)`, i = Position in der Kopfreihenfolge (mixer = 0). stem 66 % und spatial 65 % Helligkeit (Kontrast ≥ 4,5 zu dunkler Schrift).
- Nutzerfarben: `#4cc9f0`, `#ffb703`, `#e879f9`, `#a3e635`
- Nummer und Farbe vergibt der Server je Platz; sie bleiben für die Session fest (`src/core/session/sessionSlots.ts`).
- KI ohne Halter zeigt „KI für Nutzer n“ (wer sie freigegeben hat), nie „frei“. Bricht die KI ab, läuft das Plugin mit dem letzten Stand weiter und geht an den zurück, der es freigegeben hat; eine Meldung sagt das.
- Eingeklappter Streifen: Name (Vorbild nur im Tooltip), Aus/An/KI, Halter, SYNC, ▶/■, Pegel, Pfeil. Zwischenablage, Undo/Redo, Automation und Preset-Datei stehen nur aufgeklappt.
- Bedienflächen im Streifen mindestens 40 px hoch. Der KI-Verlauf liegt zugeklappt im aiMONK.
- Schein frei `rgba(61,220,132,.30)` · Schein gesperrt `rgba(170,22,34,.55)`

## Transport und Autoload (mixerMONK) — umgesetzt 2026-10-05

**Transport.** PLAY und STOP sitzen in der Kopfzeile des Mixers, nicht in einem
Plugin-Terminal. Der Mixer *ist* der Master; wer ihn hält, steuert den
Transport. Ist man nicht der Halter, ist der Knopf deaktiviert und sagt im
Tooltip warum — ein stiller Klick ohne Wirkung ist ausdrücklich nicht gewollt.
Der Status (`LÄUFT` / `HALT`) wird aus der Audio-Engine gelesen, nicht lokal
geraten, damit auch engine-seitige Änderungen (Idle-Suspend) sichtbar sind.

**Autoload Kanal 1.** Ein Lied kann in der Kopfzeile als Autoload gepinnt
werden (`AUTOLOAD`, ✕ entfernt es wieder). Beim Start des Studios liegt es auf
Kanal 1 und läuft an, sobald der Browser nach der ersten Nutzergeste Audio
erlaubt — die Autoplay-Sperre lässt vorher keinen Ton zu. Gepinnt wird bewusst
nur, was auch in der Bibliothek liegt: Ein Eintrag ohne Datei wird verworfen,
damit kein Autoload ins Leere greift.

## Signalkette — die verbindliche Insert-Reihenfolge

Die Reihenfolge im Signalweg ist **fest** und unabhängig davon, wer welches
Plugin hält. Wer den Mixer hat, ändert nur, wer bedient — nicht den Pfad.

### Signalweg-Leiste im Mixer (neu 2026-10-25)
Im Mixer-Desk (oberhalb der Kanalzüge) wird der Signalweg als Leiste
visualisiert: `biblio → drop → song → drumsampler → syntisampler → instru
→ voice → sound → stem → mixer → effect → eq → dsp → spatial → master
→ record → Main Out`. Jede Stufe leuchtet, wenn mindestens ein Plugin
dieser Stufe `ON` ist. Ein Klick springt zum zugehörigen Plugin-Streifen.
Quelle: `src/plugins/signalChain.ts` (`SIGNAL_CHAIN`).

| Stufe | Plugins |
|---|---|
| Quellen | biblio · drop · song · drumsampler · syntisampler · instru · voice · sound · stem |
| **Mixer** | **mixer** |
| Nachbearbeitung | effect · eq · dsp · spatial · master |
| Recorder | record |
| Ausgang | Main Out |

Eine Quelle im Code: `src/plugins/signalChain.ts` (`SIGNAL_CHAIN`). Sie wird
vom Mixer als Leiste angezeigt („SIGNALKETTE“) und von
`tests/signalChain.test.ts` gegen die 16 kanonischen Plugins gehalten.

**Nicht zu verwechseln mit der Kopfreihenfolge.** Die Reihenfolge der Icons im
Kopf (`plugins/registry.ts`, DJ → PRODUCING → AI → MASTERING) ist die
*Darstellung*; an ihr hängen die Modulfarben `hsl(i*22.5+11, …)`. Die
Signalkette ist eine zweite, unabhängige Achse.

## Annahmen und offene Punkte

- Betreiberkorrektur 2026-11-13 ersetzt die frühere STBY-Annahme: Aus/An/KI bilden OFF/PRO/AUTO_AI ab. aiMONK bleibt unabhängig davon dauerhaft offen; dort werden ausschließlich ausdrücklich abgesendete Texteingaben ausgeführt; keine Hintergrundläufe.
- Nummern 01–16 werden angezeigt, eindeutig nach Kopfreihenfolge (Betreiber-Vorlagen 2026-10-06). Kanalnummern 1–8 im Mixer bleiben.
- Verlässt der Mixer-Halter die Sitzung, geht der Mixer automatisch an die Person, die am längsten in der Sitzung ist (Entscheidung Betreiber).
