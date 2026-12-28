# TODO · audioMONASTRY

**Die einzige To-do-Liste des Projekts (Abschluss-SSOT-TODO).** Stand: 2026-12-21 (alle verstreuten Restlisten eingezogen, siehe 7b und Quellen am Ende). Frühere Vollprüfung: 2026-12-13 gegen `main` @ `d9e5de0`.

**Abschlussprüfung 2026-12-13:** Grundlage ist die letzte vollständige Fassung (`aaff089`, 2026-12-06),
nachdem `b1999ac` 188 offene Punkte ohne Erledigung gelöscht hatte. Jeder Punkt wurde gegen den Code
geprüft; entfernt wurde nur, was vollständig im echten Pfad wirkt. Seit der Vollprüfung vom 2026-12-02
geänderter Code wurde Zeile für Zeile bewertet, unveränderte Bereiche (Flotte, spatialMONK, Betrieb)
stichprobenartig. Teilfortschritt steht kursiv beim jeweiligen Punkt (**Prüfung 12-13**).

Zusammengeführt am 2026-12-02 aus allen To-do-Listen, Plänen und Statusberichten des
Repos (Liste der Quellen ganz unten). Jeder Punkt wurde gegen den Code geprüft, soweit
das ohne Live-Umgebung geht. Was dabei schon erledigt war, steht nicht mehr hier.
Grundsätze, Architektur und feste Werte stehen in [`SSOT.md`](SSOT.md), nicht hier.

**Regeln für diese Datei**
- Nur offene Punkte. Erledigtes wird gelöscht, die Historie liegt in git.
- Ein Punkt gilt erst als erledigt, wenn er im hörbaren bzw. echten Pfad wirkt und ein
  Nachweis vorliegt (Test, Messung, Beleg). Zustand allein ist kein Nachweis.
- Neue Aufgaben kommen hierher, nicht in neue Dateien. `npm run audit:deep -- --update-todo`
  hängt Funde automatisch unten an (Abschnitt 13).
- Markierung: **[B]** = Betreiber (Entscheidung, Geld, Zugang, Hardware), **[A]** = Agent/Code.

---

## 1. Sofort: Fehler (P0)

- [ ] **[B] Nur vor einer Veröffentlichung – Impressum:** Das Studio läuft im Privatmodus (`STUDIO_PRIVATE_MODE`, Standard `on`, siehe `SSOT.md`), Angaben sind dafür nicht nötig. Soll es öffentlich werden: Repo-Variable `STUDIO_PRIVATE_MODE=off` und Secret `AUDIO_PROD_LEGAL_JSON` setzen, `mode=legal-check` starten.
- [ ] **[B] Nur vor einer Veröffentlichung – Angaben im Datenschutz:** Drittländer und Übermittlungsgrundlage je Dienst (Vast.ai, Cloudflare, Supabase, Hetzner), Rechtsgrundlage je Verarbeitung, Löschfristen für Audio, Metadaten und Sicherungen, Einordnung der Stimme nach Art. 9 DSGVO, zuständige Aufsichtsbehörde (`LEGAL_SUPERVISORY`). Die Seite benennt diese Lücken offen; Beleglage in `docs/RECHT_ENTWURF_DATENSCHUTZ_IMPRESSUM.md`.
- [ ] **[B] Rest der Schlüsselerneuerung:** Cloudflare-API-Token und `TURN_STATIC_AUTH_SECRET` neu ausstellen (standen in der Git-Historie, Gültigkeit ungeprüft). Neue Funde verhindert der CI-Job `secret-scan`.
- [ ] **[A] Leerlauf-Abschaltung live nachweisen (kostet Geld, nur mit Ja des Betreibers):** Im Test am 2026-12-27 blieb app-1 über 60 min an, weil Scanner und Zertifikatsprüfungen auf `/` und `/login` als Nutzung zählten; behoben (`countsAsAppUse` in `server/idleSignal.ts`, media-1 fragt kein Zertifikat für die Hauptdomain mehr an). Beim nächsten Flottenstart prüfen: app-1 geht nach 30 min selbst aus (`mode=idle-log` liest das Log). Der Abbau danach ist belegt (app-1 aus → GPU in unter einer Minute gelöscht). Portal-`STUDIO_ACCESS_TOKEN` ist seit 2026-12-27 neu: KV `state` muss dabei `App aktiv` zeigen. Noch offen: Löschung nach 45 min ohne App.

## 2. Plugins und Verdrahtung (UI → Engine → Session)

### 2.1 mixerMONK (`src/components/mixer/MixerDesk.tsx`)
- [ ] **[B] Send je Kanal im Monitor abhören:** gemessen 2026-12-27 (`tests/v2MonitorFxSend.test.ts`): ein Titel läuft ohne Eingriff, ab zwei vollen Titeln greift die Master-Stufe ein, bei acht vollen Kanälen im Mittel 7–12 dB (Kompressorstufe + Limiter); das Ceiling −1 dBFS hält.
- [ ] **[B] DJ-Kanal-EQ Hi/Mid/Low und Pad-Regler – im Browser abhören** (Betreiber 2026-12-15, AGENTS.md #7). Stand 2026-12-15 umgesetzt: eine Rechnung `DeskChannelEq` in `src/core/mixer/deskChannel.ts` (Low-Shelf 70 Hz, Mid-Glocke 1 kHz Q 0,7, High-Shelf 13 kHz; −26…+6 dB, 0 dB = bitgleicher Bypass; dB-Glättung τ 10 ms, Koeffizienten je 32 Samples, instabile Sätze verworfen, keine Allokation im Block). V2-Kanalzug Quelle → `DeskChannelEqNode` → Kanalfilter → Fader (Monitor + Studio-Spiegel; Nachricht `channel-eq` über `V2LiveSink → v2SinkProcessor → V2SinkEngine`), Backend-Main je Quelle vor dem Kanalfilter (`backendMainProcessors.ts`, Werte `hi/mid/low` aus `desk.channels[ch]` über `mixerDeskParameters`). Damit vor der Summe und vor eqMONK. `MixerDesk.pushChannel` liest den Pult-Stand (nur Halter schreibt), nicht mehr nur `channelStripState`. Automation `desk.channels.N.hi|mid|low` läuft über den bestehenden Pfad (Beschriftung „EQ Hi/Mid/Low“). Pad-Skin: Regler 1–6 = Trim, Hi, Mid, Low, Color/Filter, FX-Send des Deck-Kanals (`DESK_PAD_KNOBS`, Patch auf `desk.channels[ch]`), Deck-Rate nur am Tempo-Fader (jetzt auch im Pad-Skin). MIDI-Learn hat keine Pad-Regler-Ziele (nichts anzugleichen). Tests `tests/mixerDeskChannelEq.test.ts`, `tests/mixerDeskParity.test.ts`, `tests/deckPadSkin.test.tsx`. Offen: Abhören im Browser (Kill-Charakter, Glättung, Headroom bei +6 dB), `audio:gate`/`audit:rt` nicht ausgeführt; das alte Feld `knobs` im Deck-Stand ist ungenutzt (bleibt für Sessionkompatibilität).

### 2.2 Plugin-Zustand in der Session (Regel AGENTS.md 2.2: Einstellungen leben in der Session)

### 2.3 Weitere Plugin-Verträge (aus den Plugin-Audits)

### 2.4 EQ (12-Band-SSOT vom 2026-12-02, Monitor-Regel vom 2026-12-02)

**Regel (Betreiber 2026-12-02, steht in SSOT.md Kapitel 2):** Der lokale Monitor hat keinen eigenen EQ. Hört ein Nutzer nur seinen Monitor-/Cue-Anteil, kommt der Klang ohne EQ. Ist Main im Monitor mit drin, wirkt auf diesen Anteil der Haupt-EQ (dieselben 12 SSOT-Bänder wie Backend-Main/PA). Stand 2026-12-13: A1–A3 erledigt – `V2MonitorGraph.masterEq` ist ein 12-Band-`ParametricEqNode` mit den SSOT-Specs (IDs `b0`…`b11` wie Backend), Nachricht `master-eq-bands` (`V2LiveSink → v2SinkProcessor → V2SinkEngine → V2MonitorGraph`, Prüfung `sanitizeEqBandGains` in `shared/eqBands.ts`, Wiedereinspielen in `syncMasterChain`), flache Bänder werden übersprungen, Cue-Weg ohne EQ getestet (`tests/v2MonitorMasterEq.test.ts`). Stand 2026-12-14: A4 und A6 erledigt – Low/Mid/High-Altpfad entfernt (`setEqBand(index, gain)` auf SSOT-Index, `masterMeHighpass` → Band 0); `EqPluginAdapter` rechnet die 12-Band-Kette aus `shared/eqMath.ts`, der Bounce bekommt die eqMONK-Session-Settings (`eqBounceSnapshot`).

**Paket A – Haupt-EQ im Main-Anteil des Monitors** (nachgebaut aus dem nie gepushten Zweig `fix/eqmonk-live-bands` vom 2026-11-16, angepasst an 12 Bänder)
- Abnahme Paket A: Monitor nur Cue → kein EQ hörbar/messbar; Monitor mit Main → identischer Frequenzgang wie PA; `audit:rt`, `audio:gate`, Golden-Tests grün.

**Paket B – gemeinsame EQ-Mathematik** (nachgebaut aus dem nie gepushten Zweig `feat/eq-math-headroom`: `eqMath.ts` mit 17 Tests)
- Stand 2026-12-13: `shared/eqMath.ts` (RBJ für 8 Typen, Kette, Klemmen, `isStableBiquad`, `recommendPreamp`) mit `tests/eqMath.test.ts` (20 Tests) ist da; `eqProcessor` rechnet seine Koeffizienten damit (bitgleich, Test `tests/eqProcessorStereo.test.ts`) und hält den Zustand je Kanal (A7 erledigt). Stand 2026-12-15: Verwerfen instabiler Sätze erledigt – `writeBandStagesStable` (`shared/eqMath.ts`) rechnet in einen vorab angelegten Scratch und übernimmt nur Sätze mit `isStableBiquad`; sonst bleibt der letzte stabile Satz, Zähler `unstableRejected` in `ParametricEqNode` (Monitor + Backend-Main), eqProcessor-Worklet und `EqPluginAdapter` (Test `tests/eqMatchedParityC4.test.ts`). Stand 2026-12-14: B3/B4 erledigt – Vorpegel `preampDb` (Session-Settings, Grenzen `EQ_PREAMP_*`/`sanitizeEqPreampDb` in `shared/eqBands.ts`) läuft über `updateToneShiftEQ` → `master-eq-bands` → `ParametricEqNode.setPreampDb` sowie `EqPluginAdapter`-Parameter `preamp` (Bounce); das EQ-Terminal zeigt die `recommendPreamp`-Empfehlung (+0,5 dB Reserve) mit „übernehmen“ (nur Halter) und zeichnet seine Kurve mit `shared/eqMath.ts` (`src/components/eqTerminalCurve.ts`, Test `tests/eqPreampAndCurve.test.ts`). Stand 2026-12-14: A5 und B7 Rest erledigt – `computeBiquadCoefficients` (`ParametricEqNode`) rechnet mit `shared/eqMath.ts` (Klemmen 20 Hz/0,999·Nyquist, Q 0,1–18, Shelf-Steilheit `clampShelfSlope`; 0-dB-Bypass unverändert), Backend-Main-EQ übernimmt `preampDb`; Parität Monitor 48 kHz / Backend 96 kHz vs. eqMath ≤ 0,1 dB in `tests/eqMonitorBackendParity.test.ts`.
- Stand 2026-12-15: B6 erledigt – `src/data/masteringPresets.ts` liefert nur noch Gains je SSOT-Band (Frequenz/Güte/Typ aus `shared/eqBands.ts`, keine eigenen Frequenzfelder; eqMONK-Presets waren schon reine Gains). Gains per Least-Squares (log-Raster 20 Hz–20 kHz, 96 kHz, matched) an die frühere Kurve angenähert; Abweichung je Preset max 0,00–1,72 dB, RMS ≤ 0,73 dB, jeweils besser als die bisherige 1:1-Gain-Übernahme (Test/Tabelle `tests/masteringPresetsSsot.test.ts`). Offen: Frequenz-/Q-Regler im alten `MasteringOverlay` wirken nicht auf den Klang (Audio nutzt nur Gains) – entfernen/sperren.
- [ ] **[B] B6 Presets abhören.**

**Paket C – EQ-Ausbau** (aus dem Abgleich mit Pro-Q, Ozone, Oxford, nach A und B)
- Stand 2026-12-14: C1 erledigt – EQ-Terminal „LVL“ (pegelgleicher A/B: B wird per LUFS-S des V2-Sinks auf A gezogen, ±12 dB, `src/components/eqCompare.ts`) und „Δ“ (Delta-Solo nass − trocken); nur Halter, nur lokaler Monitor über eigene Nachricht `master-eq-compare` → `ParametricEqNode.setCompare` (eigener Vergleichs-Pegel hinter der Kette, nicht `preampDb`, nicht in Settings/`syncMasterChain`/Backend-Main; Vergleichsende setzt 0 dB/aus). Test `tests/eqCompareLevelMatch.test.ts`. Nicht im Browser mit Hörvergleich abgenommen.
- Stand 2026-12-14: C6 erledigt – Sicherheitsstart beim Laden fremder Kurven (EQ-Terminal „Import“, JSON mit 12 Gains): `eqSafeStartDb` (`shared/eqMath.ts`, Spitze > +6 dB oder Leistungsmittel-Anstieg > 3 dB, jeweils inkl. Vorpegel) setzt `safeStartDb` (≤ 0, `sanitizeEqSafeStartDb`) in die eqMONK-Session-Settings (nur Halter/gültige Delegation); wirksamer Vorpegel `eqEffectivePreampDb` (geklemmt −24…0 dB) gilt identisch im Backend-Main und Monitor, gerampt im `ParametricEqNode`. Hinweis „Sicherheitsstart: −x dB, bitte bestätigen“, „bestätigen“ nur Halter. Eingebaute Presets/eigener Stand ohne Sicherheitsstart. Test `tests/eqSafeStart.test.ts`. Nicht im Browser abgenommen; Messungs-Import außer JSON-Datei gibt es noch nicht.
- Stand 2026-12-14: C5 erledigt – Messung (`tests/eqPrecisionC5.test.ts`, Q 18 bei 20/30/40 Hz, ±12 dB, HP 48 dB/Okt., Shelf; 48/96 kHz; Worklet, `ParametricEqNode`, Backend-Main): Fehler gegen Float64-Referenz −150,7 bis −174 dBFS (nur Float32-Ein-/Ausgang), Frequenzgang ≤ 1,5·10⁻⁵ dB, keine Drift über 8 s. Koeffizienten/Zustand waren überall schon Float64; ein Float32-Zustand läge bei −10 bis −75 dBFS. Behoben: Worklet hielt Gain/Frequenz/Güte/Rampen als `Float32Array` (jetzt Float64) und klemmte abweichend (10 Hz–22 kHz, Q ≤ 12, ohne Shelf-Steilheitsgrenze → NaN-Koeffizienten möglich); jetzt dieselben Klemmen wie Monitor/Backend (`shared/eqMath.ts`).
- Stand 2026-12-14: C7 erledigt – `tests/eqMeasurementChainC7.test.ts`: volle 12-Band-Kette (Preset; ±23 dB abwechselnd Q 18; Cuts 48 dB/Okt. + Shelves + Glocke Q 18) als PCM24-Beitrag über `BackendMainMixer` mit aktivem masterMONK-Limiter bei 48/96 kHz, empfohlener Vorpegel: Pegel je Messton ≤ 0,1 dB gegen `shared/eqMath.ts`, Limiter-Gain-Reduktion 0 dB, `clippedSamples`/`waveform.clipped` 0. CPU-Aussetzer bleiben bei `audio:gate`/`audit:rt` (unverändert, nicht neu ausgeführt).
- Stand 2026-12-14: C4 gemessen (`tests/eqCrampingC4.test.ts`, gegen analogen RBJ-Prototyp 20 Hz–20 kHz): RBJ weicht bei 96 kHz bis 1,44 dB ab (20-kHz-Glocke; Shelves bis 12 kHz < 0,5 dB), bei 48 kHz bis 6,97 dB. Daher optionaler matched-Entwurf (Vicanek) für Glocken, ohne Oversampling/Latenz: `shared/eqMath.ts` (`EqBandParams.matched`), `ParametricEqNode.setMatchedDesign`, Backend-Main über eqMONK-Setting `design: 'matched'`, `V2MonitorGraph.setMasterEqDesign`, Worklet-Nachricht `{ design }`. Ergebnis: 96 kHz ≤ 0,07 dB, 48 kHz ≤ 1,22 dB; EQ linear, Aliasing (`aliasingMeasure.ts`) < −137 dB. Standard bleibt RBJ (bitgleich).
- Stand 2026-12-15: C4 Rest angeschlossen – EQ-Terminal-Schalter „RBJ / Analog-genau“ (nur Halter; Session-Setting `design: 'matched'`, RBJ = Feld fehlt), Monitor (`updateToneShiftEQ` → `master-eq-bands.design` → `V2MonitorGraph.setMasterEqBands`), Terminal-Kurve/Vorpegel-Empfehlung (`EqTerminalShapes.design`), Bounce (`eqBounceSnapshot` → `EqPluginAdapter`-Parameter `design`). Parität Monitor/Backend-Main/Bounce/Kurve ≤ 0,1 dB bei 48 kHz, RBJ-Standard bitgleich (`tests/eqMatchedParityC4.test.ts`). Nicht im Browser abgenommen.
- Stand 2026-12-15: C4 matched ist Standard – `EQ_DEFAULT_DESIGN`/`resolveEqDesign` (`shared/eqBands.ts`): fehlendes Feld = matched, nur gespeichertes `design: 'rbj'` bleibt RBJ; Session speichert den Entwurf immer (`eqSessionSettings`). Gleich in Session-Stand/Terminal, eqProcessor-Worklet, `ParametricEqNode` (Monitor + Backend-Main), `V2LiveSink`, Kurve und Bounce (`eqBounceSnapshot`/`EqPluginAdapter`). matched gilt für Glocken; Shelves/Pässe/Notch haben keinen matched-Entwurf und bleiben RBJ (Shelf bis 12 kHz bei 96 kHz < 0,5 dB, `tests/eqCrampingC4.test.ts`). Referenz-Hashes in `tests/eqFilterTypesSlopes.test.ts` neu aufgezeichnet (RBJ-Hashes gelten weiter für `design: 'rbj'`), unabhängig geprüft über Frequenzgang gegen das analoge Vorbild (Backend-Main 96 kHz ohne Feld < 0,1 dB) und bitgleiche DF2T-Referenz mit matched-Koeffizienten (`tests/eqProcessorStereo.test.ts`); keine Toleranz geändert. Der Rampentest in `tests/backendMainProcessors.test.ts` prüft das Einblenden ausdrücklich mit RBJ (Einschwingen des matched-Entwurfs überschreitet dort die 0,01-Grenze bei Sample 1).
- [ ] **[B] C4 matched-Standard im Browser abhören.**

### 2.5 DJ-Decks (geprüft 2026-12-02 gegen `src/components/mixer/DeckControllers.tsx`)

Decks, Loops, Beat Jump, SYNC, Jogwheel, Slip und MIDI-Learn sind in Chromium am Ausgang gemessen (`tests/e2e/decks.spec.ts`). Grenze: ein externer Block (SFZ/Instrument) auf demselben Kanal verdrängt die Deck-Stimme (Deck läuft stumm weiter).

**Paket F – Key Lock**
- [ ] **[B] F2 Klang abhören:** Key Lock mit echter Musik (Transienten, Polyphonie).

### 2.6 DAW-Grundfunktionen (geprüft 2026-12-02)

**Paket I – Metronom, Taktart, Tempo-Map**
- [ ] **[A] I3 Pattern-Länge aus der Taktart – erst nach v1.0.0 (Betreiber 2026-12-28):** 12/14/16/20/24 Steps statt nur 16/32; eigenes Paket über Engine, Worklet, gemeinsame Uhr, Session-Format, Capture und vier Oberflächen (15 Dateien prüfen heute ausdrücklich 16/32; Risiko mittel bis hoch). Bis dahin fallen bei 5/4 die Steps 17–20 je Takt weg, das wird sichtbar gemeldet.
- [ ] **[A] I4 Rest Tempo-Map:** Punch-Lanes rechnen mit der aktuellen, nicht mit der bei der Aufnahme gültigen Tempo-Map. Keine Tempo-Rampen und keine Timeline-Grafik.

**Paket J – Aufnahme und Export**
- [ ] **[A] J2 Rest Punch:** Comp-Grenzen nur auf ganzen Takten; Folger ohne Takt-1-Anker können nicht punchen (Hinweis erscheint).
- [ ] **[A] J3 Rest rückwirkende Aufnahme:** CC/Pitchbend nur vom instrumentMONK-MIDI-Eingang; Pads und Drums ohne Note-Off (bleiben Sechzehntel).
- [ ] **[A] J5 Rest Stem-Paket:** Steps eines Kanals mit Fader auf null stehen im MIDI, obwohl sie nicht klingen.

**Paket K – Stabilität und Plattform**
- [ ] **[A] K1 Rest Watchdog:** Dynamik- und Hallstufe setzen sich nach NaN nicht selbst zurück (endet durch den Mastering-Watchdog in Stille, nicht in Störgeräusch); Render-Last in Firefox/WebKit prüfen.
- [ ] **[A] K2 Rest Browser-Matrix:** ersten Nightly-Lauf von `browser-matrix` (Firefox/WebKit, nicht blockierend) auswerten, danach über „blockierend“ entscheiden.

## 3. Backend-Main: der Weg eines Samples zur PA (Analyse 2026-11-19, R9-Reihenfolge Qualität > Funktion > Stabilität > Latenz)

### 3.1 Qualität
- Stand 2026-12-14: Harte Begrenzung vor dem Master erledigt – Beitragspakete mit Übersteuerung gehen als `BMA2` (PCM24 um 2 Bit = −12,04 dB verkleinert, Server schiebt zurück; `src/core/transport/backendMainProtocol.ts`, `server/backendMainMixer.ts`); Übersteuerung bis ±4,0 (+12,04 dBFS) erreicht den Master, begrenzt wird erst darüber. Pakete im Bereich ±1,0 bleiben `BMA1` und bitgleich; `BMA2`-Pakete verlieren 2 Bit Auflösung (Stufe 2⁻²¹, Rauschen ≈ −137 dBFS) nur in übersteuerten 10-ms-Paketen. Alte Sender (nur `BMA1`) bleiben gültig. perforMONK zeigt je eigener Quelle Clips (> +12 dBFS) und Headroom-Samples (`src/core/audio/backendMainClipStats.ts`, über Wiederöffnungen kumuliert). Test `tests/backendMainHeadroom.test.ts`.
- Stand 2026-12-15: Lücken je Quelle in perforMONK – der Server hängt `missingByTrack` (aus `missingSamplesByTrack`) an die Chunk-Metadaten des Main-Transports (nur ticketgeprüfte Empfänger), perforMONK kumuliert sie (`src/core/audio/backendMainGapStats.ts`). Sichtbar nur, solange der eigene Main-Monitor verbunden ist.
- Stand 2026-12-15: Ausblenden vor einer Lücke genau an einer Blockgrenze – der Mixer prüft beim Block N, ob das erste Frame von Block N+1 in der Warteschlange (Main-Vorlauf) abgedeckt ist; fehlt es, obwohl spätere Pakete schon vorliegen, wird das Blockende ausgeblendet (gleiche Rampe wie innerhalb des Blocks, keine zusätzliche Latenz, ohne Lücke bitgleich). Grenze: Ohne Folgedaten (Stromende oder verspätetes Paket) bleibt das Blockende unverändert, weil eine Lücke dann nicht von Verspätung unterscheidbar ist. Tests `tests/backendMainBoundaryGap.test.ts` (10/20/100 ms), Bitgleichheit `tests/backendMainBlockSize.test.ts`.

### 3.2 Funktion und Stabilität

### 3.3 Latenz
- Stand 2026-12-15: Blockraster konfigurierbar (`server/backendMainBlock.ts`, ENV `BACKEND_MAIN_BLOCK_MS` = 10/20/50/100, sonst Startfehler), **Standard 10 ms** = Paketgröße. Messung (96 kHz, 4 Quellen, 20 s Audio, ein Kern, Mix im Worker + FLAC im Hauptthread; CPU-ms je s Audio):

  | Block | zus. Latenz (Block muss voll sein) | Mix ohne Prozessoren | Mix mit EQ/DSP/FX/Spatial/Limiter | FLAC | CPU gesamt (voll) | WS-Nachrichten/s je Empfänger | FLAC kbit/s |
  |---|---|---|---|---|---|---|---|
  | 100 ms | 100 ms | 25 | 144 (inkl. JIT-Anlauf) | 17 | 16,1 % | 30 | 2983 |
  | 50 ms | 50 ms | 33 | 99 | 21 | 12,0 % | 60 | 2988 |
  | 20 ms | 20 ms | 24 | 92 | 29 | 12,0 % | 150 | 3002 |
  | 10 ms | 10 ms | 25 | 88 | 41 | 12,9 % | 300 | 3025 |

  Grenze: ≤ 25 % eines Kerns je Session für Mix+FLAC – 10 ms liegt mit 12,9 % darunter (FLAC je Block +24 ms/s gegenüber 100 ms durch STREAMINFO/Frame-Header, +1,4 % Datenrate). Je Block 3 WS-Nachrichten (Chunk-Meta, Audio, Waveform) und eine Berechtigungsabfrage je Quelle/Empfänger (3.2): bei 10 ms 100 Abfragen/s statt 10. Encoder-Ausfallschwellen (`encoder-delayed` ≥ 1 Block, `encoder-slow` > 80 %) skalieren mit der Blockdauer. Main-Vorlauf (1 s), Lückenrampen (fest 192 Samples wie bisher), Limiter-Lookahead/PDC und Widerruf „spätestens nächster Block“ (jetzt ≤ 10 ms) unverändert; Empfänger (`BackendMainPlayback`, 0,5 s Vorpuffer) sind größenunabhängig. Bitgleich zu 100 ms ohne Prozessoren und mit EQ/FX/Spatial/Mixer/Limiter inkl. Lücke und Paketversatz (`tests/backendMainBlockSize.test.ts`). Legitime Blockgrenzen-Abhängigkeiten: (1) DspFilterNode berechnet seine Hüllkurven-Koeffizienten an jedem Blockbeginn neu → gemessen ≤ 128 LSB (≈ −96 dBFS) allein, ≤ 6842 LSB (≈ −62 dBFS) nach Drive/FX-Feedback/Limiter; (2) Ausblenden vor einer Lücke an einer Blockgrenze nur, wenn Folgepakete schon vorliegen (siehe 3.1); (3) Prozessor-Snapshots wirken ab Blockbeginn (feinere Wirkung). Die Snapshot-/Prüfschleife der Transportschicht läuft weiter im 100-ms-Takt. Bench-Skript nicht eingecheckt (Messaufbau wie Test, Zeiten via `performance.now()`).

### 3.5 Architektur
- [ ] **[A] masterMONK/dspMONK: Regler ohne Wirkung.** Input, Low Cut, Tilt, Attack, Release (masterMONK) sowie Kompressor und Limiter (dspMONK) werden nur gespeichert und sind so beschriftet; Ceiling und Stärke gelten nur im Export; die Klangfarben der Mastering-Presets wirken nirgends. Betreiberentscheidung: anschließen oder entfernen.
- [ ] **[A] Prüfstände warten nicht:** fünf Skripte in `scripts/audit` nutzen async-Prädikate in `page.waitForFunction`; die gelten sofort als wahr. Auf `page.evaluate`-Abfrage umstellen wie in `backendMainAdaptersAppProof.ts`.

## 4. KI-Flotte auf Vast (8 Rollen, keine Konsolidierung – Betreiber 29.11.)

Stand je Rolle (Definition of Done D1–D6 in `SSOT.md`, Kapitel Flotte), Mieten vom 2026-12-26: **8 von 8 `APP_CONNECTED`, 0 von 8 `PRODUCTION_READY`.** Belege je Rolle: `deploy/gpu/fleet-status.json`, Zeiten: `docs/COLD_START_LOG.md`. Funktionstest: `vast-http-fleet-qa.yml` mit `production_mode=functional`.

### Phase 1 – Rest aus den Mieten vom 2026-12-26
- [ ] **[A] Kaltstart mit schnellen Hosts bestätigen:** seit Miete 6 gelten 1000 Mbit/s für alle Rollen (studio 800); darunter riss der Download der größten Image-Schicht regelmäßig ab.
- [ ] **[A] Images für Blackwell-Karten:** Basis-Image auf ein torch mit CUDA 12.8+ heben (Neubau aller Images auf dieser Basis), dann `BLACKWELL_PROVEN_ROLES` je Rolle erweitern. Bis dahin bleibt für studio nur die A100.
- [ ] **[A] vis und NVENC auf geteilten Rechnern:** Host 102319 (1 von 8 Karten) hatte kein NVENC, Host 17898 (ganzer Rechner) schon. Mit weiteren Hosts klären, ob die Aufteilung die Ursache ist, dann im Planer filtern.
- [ ] **[A] vis 1440p30 hängt am Host:** mit NVENC 16,8 fps auf EPYC 7763 (3,5 GHz, 48 ms je Bild), 28,9 fps auf Ryzen 5 7600X (5,4 GHz, 22 ms). Vermutung: Einzelkern-Tempo. Mit weiteren Hosts belegen, dann `cpu_ghz` im Planer für vis verlangen; bis dahin ist nur 1080p30 mit NVENC belastbar.
- [ ] **[A] sonicmaster zu laut:** Ausgabe −5,6 LUFS, True-Peak +0,8 dB (an der MP3 gemessen), Peak 1,0. Auf −1 dBTP begrenzen, bevor das Ergebnis in die Bibliothek geht. Die Begrenzung gehört in `services/audiomonastry-ai-runtime/sonic_engine.py` (Ausgabe vor dem Schreiben); das ändert den Quell-Fingerabdruck des studio-Images, also zusammen mit dem nächsten Image-Neubau.

### Phase 2 – Betriebsregeln und gemeinsamer Lauf
- [ ] **[A] 2.1 Rest – Betriebs-Gate live bestätigen:** `VAST_FLEET_GATE=operation` (Standard von `gpu-pods.py up`, siehe `SSOT.md`) ist fertig und getestet: eigene Frist je Rolle, eine gescheiterte Rolle beendet die anderen nicht. Live zusammen mit 2.3 prüfen.
- [ ] **[A] 2.3 Rest – Ersatzmiete im Betrieb:** Der Weg ist fertig und getestet (Ausfall → Anforderung → `gpu-pods.py replace --role` → `sync` → neue Adresse in der App). Offen: live auf Vast bestätigen, ebenso den Retry beim Start (2.2).
- [ ] **[A] 2.5 Gemeinsamer Acht-Rollen-Lauf ohne Fehler:** 2026-12-26 waren einmal alle 8 Rollen gleichzeitig bereit (Miete 2, 13,5 min), aber noch kein Lauf war über Pod **und** App vollständig grün; einzeln sind alle Rollen belegt (Mieten 4, 5 und 7). Danach `down` mit bestätigten 0 Instanzen.
- [ ] **[A] 2.6 Dreimal hintereinander erfolgreich.**

### Phase 3 – App-Integration und Lifecycle
- [ ] **[A] 3.1 Lifecycle-Worker/Fleet Manager:** `mode=fleet-up` richtet ihn auf edge-1 ein; Trockenlauf dort am 2026-12-27 live belegt (`mode=fleet-check`). Offen (kostet Geld): Repo-Variable `LIFECYCLE_APPLY=1` mit Live-Nachweis: Ausfall einer Rolle, Ersatz bereit, App nutzt neue Adresse ohne Neustart.
- [ ] **[B] Branch-Schutz für `main`:** fehlt (geprüft 2026-12-22, direkter Push möglich). In den Repo-Einstellungen PR-Pflicht und die Checks `verify`, `weight-assets`, `secret-scan`, `compose`, `browser-audio-smoke`, `Verify Summary` verlangen.

- [ ] **[A] 3.2 Dynamische Endpunkte:** fertig für ersetzte und fortgesetzte Rollen sowie nach App-Neustart (`server/podEndpoints.ts`, `tests/podEndpoints.test.ts`). Offen: Live-Nachweis zusammen mit 3.1.
- [ ] **[A] 3.3 Restore-Pfad live prüfen (I9):** `scripts/hetzner/app-from-snapshot.py` aus Snapshot 457927664; DNS durch Betreiber.

### Phase 4 – Kosten und Tiering (ohne Konsolidierung)
- [ ] **[A] 4.1 Tier-Strategie umsetzen** (Betreiber 2026-12-15): **Klärung 2026-12-16 (Betreiber): nach der Benutzung werden alle Instanzen komplett gelöscht (0 €, wenn die App nicht läuft). Nur während der Nutzung dürfen generierende Rollen gestoppt werden, und nur wenn sie schnell wieder abrufbar sind; sonst bleiben sie provisioniert.** generierende Rollen dürfen bei Bedarf nachgestartet werden; während die App im Standby läuft, auf Abruf starten statt dauerhaft mieten, wenn das günstiger ist – präzisiert 2026-12-16: alle Rollen bleiben provisioniert; eine generierende Rolle darf im Standby gestoppt gehalten werden, wenn sie aus dem gestoppten Zustand in höchstens 60 s (Ziel 30–60 s) bereit ist (in Phase 1 messen), sonst always-on. Regel `ON_DEMAND_MAX_READY_SECONDS = 60` (inklusiv) in `fleetTiering.ts`. Vorbereitet: `pods[].tiering` in `pod-fleet.json` (`startMode`, `measuredReadySeconds`, heute überall `null` → always-on) und Regel `fleetTiering.ts`. Offen: Bereitzeiten aus Phase 1 eintragen und die Entscheidung im Lifecycle-Worker (3.1) tatsächlich anwenden.
- [ ] **[A] 4.3 Experiment studio ohne Dauerresidenz** (eigener Pod bleibt): Modellwechselzeit, SonicMaster-Isolation, Readiness-Vertrag; Pins unverändert.
- [ ] **[A] 4.5 Idle je Rolle**, Kosten je Job, VRAM-/Auslastungsmonitoring.
- [ ] **[A] 4.6 Mikro-Messung Host-RAM-Cache** (14-GB-Modell Pinned-RAM ↔ VRAM, 10 Wiederholungen). Erst danach 4.3 entscheiden.
- [ ] **[A] 4.7 `ModelManager` um RAM-Cache erweitern** (nur wenn 4.6 trägt).
- [ ] **[A] 4.8 Belegung je Plugin prüfen:** bis zu vier Nutzer gleichzeitig, jeder mit einem anderen Plugin samt Modell; Ausnahme aiMONK.

### Phase V – Visuals (vis), parallel
- [ ] **[A] V1 Rest:** im Pod gerendert 1080p30 mit 30,0 fps (RTX A6000 und RTX 4090, NVENC), 1440p30 mit 29,9 fps (4090) bzw. 28,4 fps (A6000); beim Empfänger 28,8–28,9 fps über das Messfenster samt Anlauf. Offen: VRAM-Spitze und GPU-Auslastung.
- [ ] **[A] V2 Hostwahl vis:** NVENC-Prüfung und Hostwechsel bei `encoderFallback` live bestätigen.
- [ ] **[A] V3 Renderer im Pod** (Betreiber 2026-12-16 entschieden): *Seit 2026-12-16:* Server-Brücke `server/visPodBridge.ts` + `/api/visual/pod/*` (Pod-Token bleibt serverseitig), H.264/MPEG-TS vom Pod per ffmpeg → JPEG → `VisualFrameHub` → MJPEG-`/visual-out` (Browser-Bilder dann 409), Start/Stopp/Look aus dem Visuals-Schalter, Feature-Sender 30 Hz aus `VisualFeatureBus` (`src/visuals/visPodClient.ts`), Pod nicht da ⇒ sofort Browser-Rückfall, nichts blockiert Audio/Start (Tests `visPodBridge`, `visPodClient`). Seit 2026-12-16 zusätzlich: Pod-Routen nur für den mixerMONK-Halter (403 sonst), `beatPhase`/`barPhase` aus der Transport-Uhr, vis beim gemeinsamen Start Tier 2 (blockiert nie), Pod-fps bis 30 durchgereicht; keine Visual-Bedienelemente (Betreiber: vollautomatisch). Lauf gegen echten Pod 2026-12-26 bestätigt (Produktions-Image, ffmpeg enthalten). Offen: SFU-Weg fürs Pod-Video. Ursprünglicher Auftrag: Übernahme des H.264/MPEG-TS-Stroms in `/visual-out` (SFU oder MJPEG-Fallback), Steuerung aus der App und Feature-Sender aus dem Main-Mix (30–60 Hz) bauen.
- [ ] **[A] V4 Feature-Schnittstelle:** ob Songstruktur (`songformer`) und Beat-Grid (`beat-this`) aus ears in `/visual/features` ankommen, ist nicht belegt.
- [ ] **[A] V5 Preload/VRAM bei mehreren Layern messen.**
- [ ] **[A] V6 Offline-Asset-Tagging mit Vision-Modell** (Betreiber 2026-12-16 freigegeben): Modell wählen (Qualität, VRAM, Lizenz), als neue Modell-ID in Manifest/Image aufnehmen, Image neu attestieren, Tags in die Bibliothek schreiben.
- Entschieden: vis-Effektliste: Betreiber 2026-12-16 – **alle 25 Effekte bleiben**.
- [ ] **[A] V7 Melodie-Signal** (Betreiber 2026-12-16): *Seit 2026-12-16 umgesetzt:* `src/core/visual/melodyFeatures.ts` (Chroma, dominante Tonklasse, Klarheit, Melodie-Onset, Tonhöhenverlauf aus dem Analyser-Spektrum, Hauptthread), in `AudioFeatures`/`VisualFeatureBus`/Pod-Validierung/Szene, Tonklasse → Farbton, Bilder folgen der Melodie (Test `visualMelodyFeatures`, C-Dur-Tonleiter). Offen: Melody-Stem-Abgriff (`melodySource` am Bus unbelegt, alle Stems liegen auf Kanal 8); Genauigkeit bei echter Musik ungeprüft. Ursprünglich: eigenes Melodie-Feature statt Mitten/Höhen-Ersatz (`layerRoles.ts`). Aus dem Main-Mix außerhalb des Audio-Threads: Chroma (12 Tonklassen), dominante Tonhöhe/Tonklasse, Notenanschlag (Melodie-Onset), Tonhöhenverlauf; wenn vorhanden bevorzugt aus dem Melody-Stem (stemMONK). Bilder folgen der Melodie, Tonklasse → Farbton; in `AudioFeatures`, `VisualFeatureBus`, Pod-Features (`FEATURE_KEYS`) und Browser-Szene gleich.
- [ ] **[A] V8 Funktionen nach Vorbild der Live-Visual-Programme** (Resolume, Synesthesia, TouchDesigner, VDMX, Notch; Betreiber 2026-12-16: Punkte 1–6 umsetzen). **Alles vollautomatisch nach der Musik – anfangs keine Eingabe-, Steuer- oder UI-Möglichkeit für Visuals** (nur der Visuals-an/aus-Schalter im Kopf, AGENTS.md 2.1); interessant, vielseitig, individuell. Der automatische Regisseur wählt:
  1. Parameter-Modulation je Effekt: Audio-Hüllkurve (Quelle Bass/Mitten/Höhen/Melodie/Onset, Attack/Release, Bereich) und BPM-synchrone LFOs (1/4…4 Takte).
  2. Mischmodi der Ebenen (Add, Screen, Multiply, Difference, Overlay) und Deckkraft je Ebene.
  3. Automatischer Phasenwechsel aus der Musik (Aufbau/Drop/Breakdown), Drop ⇒ Höhepunkt, quantisiert auf den Takt.
  4. Beat-Repeat/Freeze/Stutter für Clips und Clip-Tempo an BPM gekoppelt.
  5. Farbpalette aus Tonart (Camelot → Farbkreis) bzw. aus Cover/Bild, für alle Effekte.
  6. Text-/Logo-Ebene (Künstler, Tracktitel aus mixerMONK, Logo) mit automatischer Ein-/Ausblendung.
  *Seit 2026-12-16 Kern umgesetzt* (`src/core/visual/`: `visModulation.ts`, `layerBlend.ts`, `phaseDetector.ts`, `clipRepeat.ts`, `visPalette.ts`, `textLayer*.ts`, zusammengefasst in `autopilot.ts`; Pod-Szene und Browser-Hook nutzen denselben Kern, geseedet je Track, ohne UI, kein Strobe – Opazität höchstens 0,65/s; Test `visualAutopilot`). Trackdaten (Titel/Tonart aus mixerMONK via `nowPlaying.ts`, `setTrack`, Pod `/visual/track`, Route `control/track`) angeschlossen; ohne Medien wirken Palette, Modulation und Text; im Browser Palette, Parameter-Modulation, Geister-Mischmodi und Text (`overlayPass.ts`). Offen: Browser-Overlay nutzt `mediaFx` (Effektkette der 25 Effekte, Effekt-Modulation) nicht – Umbau von Canvas2D-/WebGPU-Pfad nötig; WebGPU ohne Text/Mischmodi; keine Logo-Quelle im Browser; Schwellen der Phasenerkennung an echter Musik; Rendering auf echter GPU; Route/Pod-Endpunkt nur per Bereinigung/Validierung getestet, nicht per HTTP.
  Verworfen (Betreiber 2026-12-16): Strobe/Lichtanlage (nur ein Beamer/Screen, keine Lichtanlage) und Cue-Liste/Szenen-Presets (keine Bedienung). Projection-Mapping/mehrere Ausgänge nicht geplant (ein Beamer).

### Phase 5 – Produktionstest und Freigabe
- [ ] **[A] Belastungstest** mit parallelen Anfragen, Ausfalltest (GPU fällt aus), Wiederanlauf nach vollständigem Löschen, Kosten des Testzyklus, 30-min-Idle-Löschung live (`scripts/hetzner/check-idle-shutdown.sh`). Erst danach `PRODUCTION_READY`; Schlüsseltausch erst, wenn das System vollständig steht.

## 5. spatialMONK (Club-Setup, virtuelle 32 Kanäle, Binaural)

Produktvertrag und Implementierungsinventar stehen in `SSOT.md`, Kapitel spatialMONK. Bisher ist nur die Grundlage gebaut (Planer, Setup-UI, reine PCM-Messung, Adapter-Vertrag); die Tests dazu sind eingecheckt, ihr Lauf ist nicht belegt.

### 5.1 Meilenstein A – virtuell in der App (zuerst)
- [ ] **[A] Raumzustand – Rest:** Quellpositionen liegen seit 2026-12-15 nur in `room.sources` (Rack leitet die normierte Sicht ab, alte `objects` migriert); `SpatialScene.tsx` entfernt (Registry nutzt `SpatialRack`). Seit 2026-12-15 liest `resolveRoomOutputRouting` (`outputAdapter.ts`) `deviceMap` (leer = Identität; sonst nur Zuordnung, nicht zugeordnete/doppelte markiert). Seit 2026-12-15 wirkt er auf die interne `VirtualSpatialOutput` (kein Hardwareausgang). Offen: Text→Bewegung (`parseSpatialMotionText`) ist nicht in die Demo-Steuerung übernommen.
- [ ] **[A] VISUALISIEREN – Rest:** Fenster zeigt seit 2026-12-15 korrigierte Positionen, IDs, L/R-Anker, Subs, Hörer, Quellbewegung, echtes Seitenverhältnis (4×12/12×4), Warnungen und ungültiges Routing; bleibt bei Parameteränderungen offen. Offen: Fensterposition nur im Speicher (nicht in der Session). Meter folgen seit 2026-12-15 dem Session-Raum (`roomMonitorPlan`).
- [ ] **[A] Echte Messung – Rest:** Seit 2026-12-15 misst `postRouterMeter.ts` das echte Post-Routing-PCM je Satellit im Monitor-Worklet (RMS/Peak, LED, Clip, getrennt, Underrun, Verzug) über einen vorbelegten Ring mit 25-Hz-Lesen; Anzeige im Visualizer. Seit 2026-12-15: Auto-Monitor, Bus, Meter und Visualisierung nutzen einen Plan aus dem Session-Raum; Mute/Solo je Satellit aus `room.muted`/`room.soloId` → Bus-Rampe (10 ms) und Meter-Status. Offen: Messpunkt liegt vor physischer Kalibrierung/Gerät; Wechsel der Satellitenzahl baut Monitor/Transport neu auf (kurze Lücke), nur gleiche Zahl wird per Nachricht getauscht; Mute/Solo wirken auf Bus und virtuellen Ausgang, noch kein Geräteausgang.
- [ ] **[A] VirtualSpatialOutput – Rest:** Seit 2026-12-15 liefert die interne `VirtualSpatialOutput` (`virtualSpatialOutput.ts`, im Monitor-Worklet hinter dem Bus) volle 12/16/24/32-Frames plus Subs des Raumplans (Sub = 120-Hz-Tiefpass des Satellitenmittels, unkalibriert), mit Mute/Solo-Gate (10-ms-Rampe) und `deviceMap`-Routing; `postRouterMeter` misst diese Frames; Abgriff über vorbelegten SAB-Ring (64 Blöcke, Abholung 50 Hz), ohne SAB per Nachricht; UI: „virtuell, kein Hardwareausgang“. Offen: noch kein Verbraucher außer Tests (kein PipeWire/Gerät, kein Offline-Export, Visualisierung liest weiter den Meter); Gerätekanäle = Satellitenzahl, `deviceMap` > Satellitenzahl gilt als ungültig; Sub-Kanäle nicht per `deviceMap` zuordenbar; Satellitenzahl-Wechsel baut Monitor samt Ausgang neu auf (kurze Lücke); Xonar-U7-Parallelbetrieb ungeprüft.
- [ ] **[A] Panning-Qualität – Rest:** Simulation Equal-Power vs. 2D-VBAP vs. DBAP seit 2026-12-16 (`panQuality.ts`, Tabelle und Empfehlung in `SSOT.md` spatialMONK „Panning-Qualität“; Default bleibt Equal-Power, VBAP wählbar). Offen: Bericht je Lautsprecher (ID, X/Y, Azimut, Abstand, Kanal, größte Winkellücke, theoretische Verzögerung) als Export/Anzeige (Messung im Raum: Abschnitt 9b).
- [ ] **[A] Lebenszyklus:** Virtueller Ausgang: idempotentes Start/Stop, Neuaufbau bei Satellitenzahl-Wechsel und Aufräumen mit dem Monitor (`dispose`) seit 2026-12-15, 100 Zyklen im Worklet-Test ohne Wachstum. Offen: Prozessende, Neuladen, Absturz, Wiederverbindung, andere Sessions, Xonar U7 gleichzeitig aktiv, Standardausgabe unverändert.
- [ ] **[A] P1:** Messverlauf je Kanal, Diagnose-Export, deterministische Testspuren; Barrierefreiheit (Labels, Tastatur, reduzierte Bewegung, kleine Bildschirme), Aufräumen beim Schließen; vier frei belegbare Effekt-Buttons mit Prompt-Interpretation; vier Nutzer gleichzeitig am selben Layout (Lock, Konflikte, Szenenversion).
- [ ] **[A] Geprüfter Gate-Lauf:** typecheck, Vitest, lint, Build, E2E in sauberer Umgebung; Stereo-/Mono-Parität und spatialBus-Lebenszyklus nach Resets; Hot Path aller Kanäle im echten V2OutputGraph.

### 5.2 Binaural-Monitor (Kopfhörer)
- [ ] **[A] Quellenbewusster Spatial-Bus:** `V2SinkEngine` rendert einen Stereo-Monitor; für 32 Quellen braucht es einen eigenen Zweig vor der Summe mit der vom Nutzer gewählten Quellauswahl.
- [ ] **[A] Binaural-AudioWorklet je Nutzer – Rest:** Seit 2026-12-15 HRIR-Faltung der `VirtualSpatialOutput`-Satelliten (MIT KEMAR compact, Lizenz im Register, `src/core/spatial/v2/hrir/`), Interpolation 5°, Überblendung, Yaw-Parameter, Limiter, eigene Lautstärke, bitgleicher Stereo-Bypass, Schalter „🎧 3D“ in „Dein Monitor“ (Tests `tests/spatialHrirBinaural.test.ts`). Offen: nur Elevation 0°, keine individuelle/SOFA-Auswahl, keine Entfernungsdämpfung/Raumanteil; Kopfverfolgung liefert noch niemand (Yaw nur Parameter); CPU-Messung im echten Browser bei 32 Kanälen/96 kHz.
- [ ] **[A] Ausgabe an das echte Kopfhörergerät – Rest:** Seit 2026-12-15 Geräteauswahl in „Dein Monitor“ (enumerateDevices, Fähigkeitsprüfung setSinkId mit Hinweis, nur Arbeitsspeicher, `src/audio/spatial/headphoneDeviceSelection.ts`); 🎧 3D läuft per `startPreferred` auf dem eigenen Gerät, Main-Monitor bleibt auf seinem Gerät; abgestecktes/abgelehntes Gerät ⇒ Rückfall auf Standard mit Hinweis; 50× Umschalten ohne Wachstum (gemockt). DJ-Cue auf eigenes Gerät seit 2026-12-16 (siehe G7). Offen: Verhalten echter Browser (Autoplay ohne Nutzergeste), vier Nutzer im Browser.
- [ ] **[A] Tests – Rest:** HRIR-Kerne, Richtungen, NaN/Vertauschung/Klicks, 12–32 Kanäle, 128–512 Samples, Bypass seit 2026-12-15 abgedeckt. Offen: vier Nutzer (Underruns, CPU, Latenz) im Browser; WebAudio-Eingangsgrenzen (32 Eingänge) mit Fähigkeitsprüfung, Ausgangsbegrenzung auf 24 getrennt lösen.

### 5.3 Meilenstein B – nativer PipeWire-Bridge (nur auf ausdrückliche Wahl)
- [ ] **[A] PipeWire-32-Kanal-Knoten:** Fähigkeiten abfragen, native SPA-Kanalpositionen aushandeln, Knoten nur auf Anforderung unter dem aktuellen Nutzer anlegen, eigene Node-ID, beim Schließen entfernen, verwaiste Knoten nach Absturz per Besitz-Token aufräumen, Standardgerät nie ohne Zustimmung ändern, kein root, nur lokal authentifizierte Bridge. Kein Pulse-AUX16–AUX31 (`scripts/spatial-virtual-32.sh` bricht bewusst sicher ab).
- [ ] **[A] Status, echte PCM-Aktivität und Zuordnungsgültigkeit in der UI; tatsächliche Kanalzahl messen** (Browser-`AudioDestinationNode` kann abmischen).
- [ ] **[A] P1:** Offline-Render ohne Hardware mit 32-Kanal-WAV/CAF-Export; Leistungstests (48 kHz, 128–512, 12/16/24/32, vier Nutzer, hohe Last, Drift, Geräteverlust).

### 5.4 Meilenstein C – Geräte (USB/LAN, Sponsor-Hardware)
- [ ] **[A] Stabile logische Kanäle** SAT01..SAT32, SUB01..SUB02, getrennt von physischen Ports; Kanalzuordnung und Rate je Gerät speichern.
- [ ] **[A] Adapter nach Fähigkeiten** (probe, aushandeln, öffnen, schreiben, messen, stoppen, freigeben; fail-closed): USB über ALSA/PipeWire, LAN über das echte Protokoll (AES67/RTP+PTP, lizenzierte Dante-Endpunkte, AVB/Milan). Ein Geräte-Dropdown, Zuordnung, TEST/BESTÄTIGEN, Profil speichern; Renderer und Projekt bleiben unverändert.
- [ ] **[A] Mock-Profile** (32 USB, 32 LAN, 34 diskret) mit Vertragstests; danach echtes Sponsor-Modell mit Hardware-Loopback zertifizieren.
- [ ] **[B] Referenz-Hardware** (z. B. RME Digiface USB + 4 × ADA8200 bei 48 kHz) nur als Referenz; 32 + 2 Subs braucht einen eigenen Ausgangsplan. Verstärkerleistung und Lautstärke bei Zuordnungstests sicher halten, ausdrückliche Bestätigung.
- [ ] **[B] Hardware-Freigabe** erst nach echtem 32-Kanal-Loopback, Takt-Drift, Mehrkanal-DAC-Routing, Polarität, akustischer Impulsantwort und Sicherheitstests.

### 5.5 Meilenstein D – Einmessen (Xonar U7)
- [ ] **[A] U7 unabhängig halten** (Stereo/2.2), Linux-Capture/Playback und Vollduplex prüfen; keine Phantomspeisung annehmen.
- [ ] **[A] `EINMESSEN`-Knopf** nur bei geprüfter Schnittstelle, Eingang, Berechtigung und Sicherheits-Checkliste. Modus A: kalibriertes Mikro mit Kalibrierdatei (TXT/FRD); Modus B: normales Mikro, nur relative Pegel und grobe Bänder mit Vertrauensangabe, keine absoluten SPL-Aussagen.
- [ ] **[A] Iterativ messen:** Kanal für Kanal, log. Sweep, ≥ 3 gültige Wiederholungen je Position, 3–5 Mikropositionen; Rauschen, Clipping, Zeitreferenz, Fehlrouting, Polarität erkennen. Korrekturen nur als bestätigte, umkehrbare Session-Korrekturen mit A/B und Rücknahme; ohne echte Ausgänge keine akustische Korrektur.
- [ ] **[A] P1:** globaler Assistent „Audio-Interface / Routing / Mikrofon / Messung“ für alle Plugins; REW-Methodik als Referenz, nur lizenzierte/offene DSP-Implementierungen.

### 5.6 spatialMONK-Architektur-Backlog (SP-*, aus dem früheren Architekturplan)
SP-P0-01…06 seit 2026-12-15 erledigt (Belege: `tests/spatialMonoRegression.test.ts`, `tests/spatialRoutingInventory.test.ts`, `tests/spatialBusLifecycle.test.ts`, `tests/spatialNodeLifecycle.test.ts`, `tests/spatialCapabilitySplit.test.ts` mit `SPATIAL_CAPABILITIES` in `pluginContract.ts`). SP-P1-02 seit 2026-12-16 erledigt (exakter 2D-VBAP `vbap2d.ts` als wählbares Gesetz `room.panLaw` im Monitor-Bus und in der Offline-Referenz; Beleg `tests/spatialVbapPanLaw.test.ts`: 360°-Sweep, Wrap, Energienorm, Paarwahl, Grenzfälle, klickfreie Umschaltung, Kanal-ID). SP-P1-03…08 seit 2026-12-16 erledigt: 03 explizites Ausgangslayout `virtualSpatialOutputLayout` (SAT01.., SUB01..), 16+2 eigene Puffer, Impuls-Isolation; 04 `setDevice`/`resolveV2DeviceMapping`/`renderToDevice` in `V2OutputGraph.ts`, Stereo/8/16/24-Kanal-Loopback nur simuliert (Fixture); 05 LR4 80 Hz (`bassManagement.ts`), Satelliten-Hochpass, zwei getrennte Subs (nächster Sub laut Raumplan) statt 120-Hz-Näherung, Summe flach ±0,05 dB und phasengleich; 06 `spatialOutputPdc`/`spatialBlockEndFrame` in `v2Pdc.ts` (Faltung 0, Crossover 0 + ausgewiesene Gruppenlaufzeit, Main/PA +0, ganzzahlig ohne Drift); 07 Label/Tooltip mit Gerätekanälen und „simuliert, kein Hardwareausgang“; 08 `scripts/spatial-regression.ts` mit 18-Kanal-WAV/FFT/Impuls/Kanal-ID/Mute-Automation und Goldens (`tests/fixtures/spatial-regression-goldens.json`) im Workflow `spatial-monk.yml`. Belege: `tests/spatialBassManagement.test.ts`, `tests/spatialOutputDevicePdc.test.ts`, `tests/spatialVirtualSpatialOutput.test.ts`. Offen bleibt nur, was echte Geräte braucht (5.3/5.4) und eine Mess-IR echter Subs (5.5). SceneV2 (`src/core/spatial/v2/model.ts`) ist weiter nur teilweise begonnen. Test- und Release-Gates dazu in `SSOT.md`, Kapitel spatialMONK.
- [ ] **[A] SP-P2-01** SOFA-HRTF + Interpolation + FIR/FFT (deckt sich mit 5.2).
- [ ] **[A] SP-P2-02** DBAP + 2D-HOA für Beds; Lokalisation/Energie gemessen.
- [ ] **[A] SP-P2-04** 4×4-m-Raumprofil und Lautsprecher-Messassistent; reproduzierbares 16-LS-Profil.
- [ ] **[A] SP-P3-01** ADM-BWF/ADM-OSC, Audio-over-IP-Bridge.
- [ ] **[A] SP-P3-02** Text → Bahn als validierte Befehle (Vorschau, Undo, Rechteprüfung).

## 6. Betrieb und Deploy (Hetzner + Vast)

- [ ] **[A/B] Generalprobe Produktionsstart** (Ablauf in `docs/HETZNER_DEPLOY.md`): Image bauen und pushen → Knoten provisionieren (ab hier kostet es) → App deployen und Knoten-`.env` mit Secrets versorgen (`chmod 600`) → SFU + TURN verdrahten (Profil B) → GPU-Rollen auf Vast starten (Abschnitt 4) → Abnahme.
- [ ] **[A] Abnahme nach dem Deploy – Rest:** Generalprobe 2026-12-13 über `production-deploy` (`fleet-up`, 3× cpx32 + cx23, nbg1) grün: HTTPS/ACME, `/api/health` (commit = Branch-HEAD), `/api/online`, `/api/cloud/health` (Supabase service_role + R2 PUT/DELETE ok), `/api/library` (999 Samples, 434 Tracks), Uploads beschreibbar, `/api/metrics`, Impressum/Datenschutz, Stresstest (0 Fehler, Relay 20/20, session-full), SFU-Signalisierung/DTLS/Producer/Consumer. Offen: SFU-RTP-Bytes > 0 vom Runner (aus dem Cloud-Container kein UDP), Browser-Teil (Mixer, Session 1/4, Visuals ≥ 30 fps, Upload überlebt Neustart).
- [ ] **[A] Beenden auf 0 €:** Vast-Rollen `down` mit bestätigten 0 Instanzen, `bash scripts/hetzner/delete-fleet.sh` (Löschen, Stoppen reicht nicht), `python3 scripts/apptest-gate.py --group cost --run`. Snapshots: nur den letzten je Rolle behalten.
- [ ] **[B] `SCRAPE_TOKEN`** in die `.env` von app-1 und edge-1 (Prometheus-App-Job bleibt sonst 401).
- [ ] **[A] Portal-Worker ohne Route:** seit dem Wechsel auf Hetzner DNS hat `services/portal-worker` keine Cloudflare-Zone mehr (`routes = []`); Login läuft seit 2026-12-13 direkt am App-Server (`server/studioLogin.ts`, `/login`, kurzlebiges signiertes Session-Cookie, nie Master-Token). Offen bleiben Start-Seite (Flotte wecken) und Auto-Abbau per Cron. Entscheiden: Portal auf eigenem Cloudflare-Host wiederbeleben (Origin-DNS-Code auf Hetzner DNS umstellen, Caddyfile.origin → ACME) oder löschen.
- [ ] **[A] www.audiomonastry.de ausrollen:** Zertifikat und Weiterleitung stehen im Repo (`Caddyfile`, `WWW_DOMAIN` aus `fleet-env.py`), live erst nach dem nächsten `fleet-up` oder `mode=deploy`; `app-update` tauscht nur `dist/` und lehnt Caddyfile-Änderungen ab.
- [ ] **[A] Deep-Test-DNS (`scripts/hetzner/deep-test-run.sh` T2) auf Hetzner DNS portieren:** der Subdomain-Pfad mit Scope-Guard lief über das entfernte `cf-dns-ensure.py`; T2 bricht bis dahin fail-closed ab.
- [ ] **[B] Repo-Secrets `SB_URL` und `SB_SERVICE_ROLE`** anlegen, damit der nächtliche RLS-Abgleich wirklich läuft (Nightly reicht sie seit 2026-12-02 durch).
- [ ] **[A] Off-Site-Backup auf dem Knoten nachweisen:** `scripts/r2-backup-run.sh` fährt `r2-backup.mjs` seit 2026-12-13 ohne Host-Node im App-Image (Docker); `backup-run.sh`, `backup.sh`, `backup-supabase.sh` und der Watchdog nutzen ihn. Offen ist nur der echte Lauf auf app-1 (`bash scripts/r2-backup-run.sh --check` → `docker:…`, danach Upload + Restore mit gleichem SHA-256).
- [ ] **[B] TURN über TLS umsetzen:** Sechs-Schritte-Plan steht seit 2026-12-13 in `docs/OPS_RUNBOOK.md` (Restrisiken → „TURN ohne TLS“); der Server akzeptiert `turns:` bereits. Braucht DNS `turn.<domain>`, Zertifikat auf sfu-1 und eine Firewall-Regel (Betreiber).

## 7. Qualitätssicherung und Aufräumen

- [ ] **[A] Unerreichbare Oberflächen:** `FXEngineTerminal` und `DSPTerminal` (die App zeichnet `EffectRack`/`DspRack`) samt ihren Tests entfernen. Supabase-Werte im Browser-Bundle (`cloudConfig`) braucht die App nicht mehr, Preflight und Build-Args verlangen sie noch: Betreiberentscheidung.
- [ ] **[A] Deep-Test gegen die Hetzner-Instanz** (`docs/DEEP-TEST-PLAN.md`): T0–T5 grün mit Report im Repo, alle nicht-`@ai`-Specs grün, Negativ-Suite belegt „AI strikt aus“ (kein GPU-Traffic), Flotte danach gestoppt, Snapshots intakt.
- [ ] **[A] E2E-Ausbau, Rest:** ersten Nightly-Lauf von `collab-smoke` prüfen (läuft nur auf `main`); Paketverlust (netem), Audio-Messung per `OfflineAudioContext`, WebKit/Firefox mit Fake-Media, Unterbrechungen auf echten Geräten.

## 7b. Abnahme vor dem Release (eingezogen 2026-12-21 aus `RELEASE_TODO.md` und den Restlisten)

Aus den 33 Tickets des Planzweigs `docs/release-todo-2026-11-21` stehen hier nur die Punkte, die weder im Code erledigt noch oben schon geführt sind. Alle Nachweise gehören auf dieselbe Release-Revision.

**Software (ohne GPU und Hardware)**
- [ ] **[A] Ersatz-Flotte, Rest (AM-22):** B0–B7, C und E sind am 2026-12-27 lokal gelaufen (`docs/VERKABELUNG_TESTAUFTRAG.md`). Offen: Phase D im Docker-Image und I4–I9/I11 an der laufenden Anlage.

**Mit laufender Flotte (kostet Geld, nur mit Ja des Betreibers)**
- [ ] **[A] Funktionsprobe je KI-Aufgabe** (aus der Apptest-Liste, ergänzt Phase 1 in Abschnitt 4): SongFormer/beat_this auf echten Dateien, 6-Stem (bf16 gegen fp32, Laufzeitfaktor), TTS mit Referenzstimme, MOSS-SFX samt Warmup, ACE-Step lego/extract/complete/repaint mit Kontext und Abbruch, `POST /api/voice/sing` mit Text. Je Fall Ergebnis, Latenz und Spitzen-VRAM (`scripts/collect-vram-report.py`).
- [ ] **[A] KI aus, live belegt:** `tests/e2e/aiNegative.spec.ts` gegen die Instanz, alle Antworten `503 AI_DISABLED`, kein GPU-Verkehr.
- [ ] **[A] Restore und Aufräumen durchspielen (AM-29):** Nutzung → 30 min Leerlauf → Snapshot verfügbar → Löschen → Wiederherstellen; dabei neuer Login in der Karenz, laufender Auftrag und fehlschlagender Snapshot.
- [ ] **[A] Kostenalarm `fleetMaxEurPerHour`** und die Host-Alarme (Node-Exporter, cAdvisor) einmal echt auslösen (aus `OPS_RUNBOOK`).
- [ ] **[A] Frontier-Modelle** (`deploy/gpu/frontier-candidates.json`): Kandidaten bleiben draußen, bis Dateien und Hashes, Lizenz/Zugang, R2-Integrität, Handler, VRAM unter Last, Stem-A/B, Executor-Prüfung, Rollback und Kostenlimit belegt sind. Kein STT/Mikrofon-Weg.

**Freigabe**
- [ ] **[A] Freigabeprüfung (AM-31):** je Plugin eine Zeile mit Revision und Beleg für alle 16, Go/No-Go mit Datum; CI, Ersatz-Flotte und Staging auf derselben Revision, geübter Rollback.
- [ ] **[A/B] Veröffentlichen (AM-33):** Tag, Versionshinweise, Digests, Wiederherstellungspunkt; danach Smoke mit Login, Projekt laden, Stereo-Main, Zusammenarbeit, KI-Start.

## 8. Handprüfungen (nur mit Menschen oder Hardware möglich)

- [ ] **[B] GPU-Live-Kosten und Langzeitverhalten** bei Vollbetrieb.
- [ ] **[B] Einmal mit echten Geräten prüfen** (Software am 2026-12-27 im Browser am Ausgang gemessen, `tests/e2e/decks.spec.ts`, `tests/e2e/dawSession.spec.ts`): DJ-Controller (Jogwheel, Slip, gelernte Tasten), zwei Ausgabegeräte bzw. Bluetooth-Kopfhörer, VOICE→MIDI mit Mikrofon, ⌘-Kürzel am Mac, Folger-Klick gegen hörbaren Main (Loopback).
- [ ] **[B] Cookie-Sicherheit im Portal-Worker – Restbefund F-1:** Attribute (HttpOnly, Secure, SameSite=Lax, Path=/, kein Domain) und Signaturprüfung (jetzt zeitkonstant) sind seit 2026-12-13 in `tests/portalWorkerCookies.test.ts` belegt. Offen: im Standardmodus trägt das Cookie den Master-Token; `STUDIO_SESSION_MODE=session` mit gleichem `SESSION_SECRET` in Worker und app-1 setzen und im Browser prüfen (Achtung: `install-idle-shutdown.sh` kann auf dem App-Knoten ein eigenes `SESSION_SECRET` erzeugen).
- [ ] **[B] Geschmack der Visuals** (Session-Ende-Umfrage).

## 9. Offene Entscheidungen für den Betreiber

Getroffene Entscheidungen, auch der Release-Umfang v1.0.0, stehen in `SSOT.md` Kapitel 2.

### 9a. Rack-Design

U1 bis U9 hat der Betreiber am 2026-12-21 entschieden, sie sind umgesetzt (Regeln in `AGENTS.md` 2.2 und `docs/UI_SPEC.md`).

- [ ] **[B] U5 am Gerät prüfen:** Bedienflächen im Streifen auf echtem Tablet und Handy antippen; auf dem Handy bleibt die verkleinerte Kopie trotz 40 px klein.

**Beim Schnitt 2026-12-16 unfertig liegen geblieben (nicht übernommen, neu starten):** SP-P2-02 (DBAP + 2D-HOA für Beds, Messung) und die automatisierte Chromium-Abnahme der DJ-/Undo-/EQ-Punkte (`scripts/audit/browserAcceptanceDecks.ts` war begonnen). Beide Worker wurden vom Nutzungslimit gestoppt; ihr Zwischenstand ist ungeprüft und nicht im Repo.

## 9b. Zurückgestellt bis alles andere erledigt ist (Betreiber 2026-12-16)

Erst nach allen übrigen Aufgaben, **gemeinsam beim Vier-Personen-Test**; der Vier-Personen-Browsertest startet erst, wenn die App sinnvoll läuft. Hörtests und eigene Geräte (Kopfhörer, Bluetooth, Hardware) gehören dazu und stehen nicht in den Haupt-Aufgaben:

- Vier-Personen-Test (WAN, Audio-Strom, Locks, Wiederverbindung; bisher nur lokale Vier-Kontext-Nachweise R6–R8; dazu vier Nutzer im Browser für Binaural/Cue: Underruns, CPU, Latenz).
- Hörtests: Sony WF-1000XM4 (A2DP-Stereo, Bluetooth-Latenz), V2-Drum-/Synth-Stimmen, additive Instrumente 1..50, Solo-Pegelgrenze, Panning im Raum.
- Eigene Geräte: Xonar U7, 2.1-System, MIDI-Controller; Verhalten echter Browser mit eigenem Kopfhörer-/Cue-Gerät (Autoplay, Bluetooth-Latenz gegen Main); physische Monitorlatenz < 20 ms mit kalibriertem Loopback.

## 10. Visionen (Sandbox – erst nach Benchmark aufnehmen)

- Idee B · Mix-Doktor: Pegel-, Clip-, Phasen- und Bass-Konflikt-Check pro Kanal mit Ein-Klick-Gain-Staging
- Idee C · Jam-Sync: Netz-Ampel pro Nutzer und taktgenaue Ausführung entfernter Eingaben
- WASM-SIMD-DSP-Kernel (Mixer/Summe, 128 Kanäle) · WebCodecs (Opus-Stems) · WebTransport-Stem-Streaming (QUIC) · WebGPU-Spektral-Effekte
- Hybride Engine (Low-Latency + High-Quality, PDC) · OPFS-Sample-Cache (> 2 GB, nur als ausdrückliche Nutzerfreigabe nach AGENTS.md 2.2) · MPE/Polyphonic Aftertouch (MIDI 2.0) · DAWproject-Export
- Nativer Client (Tauri) für ASIO/CoreAudio/PipeWire · CRDT (Yjs/Automerge) für Undo/Redo und > 10 Nutzer (heute kein zentrales Undo/Redo, nur Spatial-Snapshot-Undo)
- Eigene Modell-Runtime (ONNX/WASM) · KI-Co-Producer Level 2 · Spatial 24.2 + Ambisonics HOA3 · Session-Cloud (E2E-verschlüsselt) · Broadcast-Modus (1 Produzent → N Zuhörer)
- Patch-Bay-Router, Hardware-Clock, Steckmodul-Hub, Auto-Codegen, Edge-NPUs, Analog/Digital, Routing-Vorschläge, Paritätstest (VISION-B1..B8)
- Optionaler Smartphone-IMU-Bridge für Kopfverfolgung im Binaural-Monitor

### 10.1 Ausbau DJ/DAW (Abgleich 2026-11-16, nach den Grundfunktionen aus 2.5/2.6)
- DJ: Pre-Listen-Sandbox im Cue · Automix an SongFormer-Grenzen · Beatgrid-Editor mit „fluidem“ Grid · Stem-EQ und Stem-Swap · Hybrid-Stems (offline auf studio rechnen, in R2 cachen, live nur mischen) · Telefon als Fernbedienung für das eigene Plugin
- DAW: Step-Sequencer mit Wahrscheinlichkeit/Ratchet/Länge je Reihe · Pattern-Referenzen statt Kopien · Akkordspur mit „Snap to Key“ · allgemeines Sidechain/Ducking (heute nur dropMONK) · Freeze/Prerender unbedienter Kanäle · Lazy-Load der Plugins nach Manifest · Clip-Zugriff als Plugin-Vertrag (ganzer Clip + Timing + Tempo) · DAWproject immer mit gebouncten Einzelspuren
- Zu überlegen (berührt Grundsätze oder groß): mehrere Spuren innerhalb eines Kanals (Kanal bleibt Lock-Einheit) · paralleles Routing in dsp/effectMONK · universelle Modulation (`modMatrix.ts`; Rechte bei Locks klären) · Fremd-Plugins (WAM/WebCLAP) nur mit Sandbox und Auto-Bypass · CDJ-/OneLibrary-Export (Format nicht offen) · Ableton Link nur über native Brücke · Beat/BPM/Abschnitt nach außen statt Lichtsteuerung · Lyrics auf dem Beamer (Lizenzen) · agentischer Assistent mit fester Befehlsliste, Rechten und Undo · GPU-Kosten der Session in perforMONK

### 10.2 Ausbau EQ, Kopfhörer und Raum (Abgleich 2026-11-16)
- Import/Export im REW-/Equalizer-APO-Textformat (`Filter: ON PK Fc … Gain … Q …`) · Zielkurven (Flat, Harman-artig, Studio-neutral) · AutoEQ-/OPRA-Kopfhörerkorrektur (Datenlizenz vorher prüfen) · FIR-Faltung mit IR-Import über `partitionedConvolver.ts` (Pegelreserve, Tap-Länge/CPU anzeigen) · Hybrid IIR (Bass) + kurze FIR · Crossfeed für Kopfhörer · EQ-Match aus Referenzaufnahme · dynamische EQ-Bänder · EQ-Stand je Ausgabegerät und Nutzer in der Session · Phase-Invert und Delay je Kanal · Signalpfad-Anzeige mit ms je Stufe · eigene Kopfhörerkorrektur je Nutzer nur im Cue-/Monitor-Pfad
- Zu überlegen: Raummessung im Browser (nur mit kalibriertem Mikrofon und begrenzter Anhebung) · Mehrlautsprecher-Raumkorrektur erst nach Messung und Faltung · Upsampling höchstens im Offline-Bounce · Konfigurationsexport im CamillaDSP-Format für externe Raumsysteme

## 11. Wiederkehrende Prüfliste vor jedem Commit

Keine offene Aufgabe, sondern die feste Routine (früher DEPLOY_TODO):
`npm run verify` → Exit 0 · `bash scripts/hetzner/launch-preflight.sh --build --full` → Exit 0 · keine neuen `process.env.X` ohne Eintrag in `supabaseKeys.ts`/`push-node-env.sh` · keine neuen `import.meta.env.VITE_*` ohne ARGs in beiden Dockerfiles, Compose und `deploy.sh` · kein `??` mit Env-Variablen · Tests für neue Env-Namen · Changelog in der Commit-Nachricht.

## 12. Überholt und deshalb nicht übernommen

Diese Punkte standen in den alten Listen, gelten aber nicht mehr:
- **RunPod-Schritte** (DEPLOY_TODO Phase 3/4.5/6, DEPLOY_STATUS_REPORT, DEPLOY_FINAL_STATUS, INTEGRATION_STATUS): Provider ist Vast (`deploy/gpu-provider.json`); gilt als Abschnitt 4.
- **visualsUMSETZUNGSPLAN** (RunPod-Endpoints, FLUX/SDXL, Wan-Video-Worker, LoRA-Training): FLUX/Wan/Trainingsstarter sind seit 2026-11-13 endgültig entfernt (AGENTS.md 2.3).
- **„Acht A40-Pods“** (podliste.md, AI_FLEET_6X48_PLAN): Karten je Rolle stehen in `deploy/gpu/pod-fleet.json`; die dort verlinkte RUNPOD_FLEET_SSOT gibt es nicht mehr.
- **R19-WAN-Bot-Schritte** (Bot-SSH, Admin-Passwort, CCX33-Simulation): Runde abgeschlossen; der WAN-Nachweis steht als Handprüfung in Abschnitt 8.
- **EQ-Befund vom 2026-11-16 (eqMONK zeigt 36 Bänder, hörbar wirken 3):** durch die 12-Band-SSOT vom 2026-12-02 gelöst; die PA wendet alle 12 Bänder an. Für den Monitor gilt seit 2026-12-02 die Regel aus 2.4 (kein eigener EQ, Main-Anteil mit Haupt-EQ). Die drei Zweige vom 2026-11-16 (`fix/eqmonk-live-bands`, `feat/eq-math-headroom`, `feat/dj-deck-tempo-keylock`) wurden nie gepusht; ihr Inhalt ist in 2.4 (Pakete A, B) und 2.5 (Pakete E, F) nachgebaut beschrieben.

- **RELEASE_TODO AM-01…06, 08, 09, 12, 15…19, 24, 25:** im Code erledigt oder oben an anderer Stelle geführt (Typecheck/Lint, PCM-Senken, 100 Bus-Neuaufbauten, Limiter −1 dB, Mixer-Regler samt Send/Makros/Pads, Preset-Papierkorb, Ereignisse, Scratchpad). Zugangsdaten hat der Betreiber laut eigener Angabe am 2026-12-21 getauscht.
- **Apptest-Liste, RunPod-Zeilen** (Endpoints, Guthaben, Pod-IDs) und **ZUK-001/003/004/005:** Provider ist Vast; WASM-Knoten, Faltung und Automation sind eingebunden.
- **spatialMONK-Ledger/-Scope/-Handoff vom 2026-11-09:** Monitor-Worklet, PCM-Bus, HRIR-Binaural und Messung sind gebaut; Reste stehen in Abschnitt 5, Sony/A2DP in 9b.

## 13. Automatische Funde (audit:deep)

<!-- audit:deep --update-todo haengt neue Funde unter dieser Zeile an. -->

---

**Quellen dieser Zusammenführung (gelöscht, Historie in git):** `MASTERTODOENDE.json`, `DEPLOY_TODO.md`, `VerkabelungsToDo.md`, `docs/TODO_VERDRAHTUNG.md`, `vasttodo.md`, `visualsUMSETZUNGSPLAN.md`, `podliste.md`, `docs/architecture/spatialMONK_MASTER_TODO_V4.md`, `docs/architecture/spatialMONK_VIRTUAL_BINAURAL_IMPLEMENTATION_PLAN.md`, `docs/architecture/spatialMONK_V2_IMPLEMENTATION_STATUS.md`, `docs/architecture/spatialMONK_LOCAL_INSERT_WIRING_STATUS.md`, `docs/architecture/spatialMONK_32_SOURCE_BINAURAL_BATCH_STATUS.md`, `docs/GOLDEN_MASTER_STARTUP_PLAN.md`, `docs/VAST_EIGHT_ROLE_TEST_PLAN_2026-11-11.md`, `docs/VAST_MIGRATION_STATUS_2026-11-11.md`, `docs/VIS_RENDERER_PLAN.md`, `docs/AI_FLEET_6X48_PLAN.md`, `docs/DEPLOY_FINAL_STATUS.md`, `docs/DEPLOY_STATUS_REPORT.md`, `docs/INTEGRATION_STATUS.md`, `docs/integration/INTEGRATION_PLAN.md`, `docs/R19_BOT_STATUS.md`, `docs/R19_FINAL_STATUS.md`, `docs/R19_PHASE3_STATUS.md`, `.hermes/plans/…-verify-audiomonastry-fleet.md`, offene Punkte aus dem Prüfbericht vom 2026-12-02 und die drei TODO-Kommentare im Code. Am 2026-12-21 zusätzlich: `RELEASE_TODO.md`, `docs/audits/mixer_audit1_idea_destroyer.md` und `docs/audits/plugin-findings-index.json` (nur Zweig `docs/release-todo-2026-11-21`, Commit `989b2640`), `docs/HANDOVER_2026-12-16.md`, `docs/APPTEST_ABHAK_LISTE.md`, `docs/architecture/spatialMONK_IMPLEMENTATION_LEDGER_2026-11-09.md`, `docs/architecture/spatialMONK_FOUR_USER_EXISTING_MONITOR_BINAURAL_SCOPE.md`, `docs/architecture/spatialMONK_MONITOR_WORKLET_INTEGRATION_HANDOFF.md`; offene Punkte aus weiteren Dokumenten verweisen seither hierher.
