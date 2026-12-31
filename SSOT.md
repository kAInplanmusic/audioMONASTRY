# SSOT · audioMONASTRY

**Die einzige Quelle der Wahrheit (Dokumentation).** Stand: 2026-12-02.

Zusammengeführt am 2026-12-02 aus allen Dokumenten, die sich als SSOT bzw. „einzige gültige
Quelle“ bezeichneten (Liste ganz unten). Der Inhalt der Kapitel 3–6 ist wörtlich aus den
Quelldokumenten übernommen; nur die Überschriften sind eine Ebene tiefer gesetzt. Aufgaben
und offene Punkte stehen **nicht** hier, sondern in [`TODO.md`](TODO.md).
Verbindliche Arbeitsregeln für Agenten und Entwickler: [`AGENTS.md`](AGENTS.md).

**Regeln für diese Datei**
- Ein Fakt steht genau einmal: entweder in einer maschinenlesbaren Datei (Kapitel 1) oder hier.
- Werte, die Code liest, gehören in die Datei aus Kapitel 1, nicht in diesen Text.
- Vergangenes wird nicht umgeschrieben; überholte Abschnitte sind als historisch markiert.

## Inhalt
1. Maschinenlesbare Quellen (Code und Konfiguration)
2. Architekturentscheidungen und Prüfketten
3. Server-Flotte (Hetzner)
4. KI-Flotte (Vast): Konfiguration, Startbedingungen, Konstitution
5. Umgebungsvariablen und Secrets
6. spatialMONK

---

## 1. Maschinenlesbare Quellen (Code und Konfiguration)

Diese Dateien sind die Wahrheit; Dokumente verweisen nur auf sie.

| Thema | Quelle |
|---|---|
| GPU-Provider (heute Vast) | `deploy/gpu-provider.json` |
| GPU-Rollen, Karten, Modelle je Rolle, Budget | `deploy/gpu/pod-fleet.json` |
| Modell-Identitäten und Revisions-Pins | `services/audiomonastry-ai-runtime/model_manifest.json` |
| Vast-Images, Attestierung, Buildquelle | `deploy/vast/images.json`, `deploy/vast/image-attestation.json`, `deploy/vast/build-contract.json` |
| Kostenobergrenze Live-Audit (R7) | `deploy/live-audit-cost-bound.json` |
| Hetzner-Rollen und Servertypen | `scripts/hetzner/provision-fleet.sh` (Tabelle in Kapitel 3 wird dagegen getestet) |
| Plugin-Registry (16 kanonische Plugins + 3 Systemmodule) | `src/plugins/registry.ts`, `src/plugins/pluginContract.ts`, `src/plugins/legacyAliases.ts` |
| Worklets (Ladeliste) | `public/plugin-manifest.json` |
| EQ-Bänder (eqMONK 10, masterMONK 15) | `shared/eqBands.ts` |
| Mixer-Kanäle (8) | `V2_CHANNELS` in `src/core/audio/V2StudioGraph.ts` |
| Datenbankschema und RLS | `supabase/migrations/*.sql` (angewandter Satz; `database/` ist historisch), Registry `ai_migrations` = Dateiname |
| Prüfketten (welches Gate wo) | `package.json` (`verify`), `.github/workflows/*`, Erläuterung `docs/VERIFY_MATRIX.md` |
| Belegregister | `EVIDENCE_REGISTRY.json` |

## 2. Architekturentscheidungen und Prüfketten

Übernommen aus `MASTERTODOENDE.json` (`architectureDecisions`, `gates`, `budget`) und an den Stand
2026-12-02 angepasst; die Grundsätze selbst stehen in `AGENTS.md` (Kapitel 1, 2 und 5).

- V2 ist der einzige Produktiv-Audiopfad; V1-Code ist entfernt.
- Main-/PA-Sound wird im Backend gerendert (Backend-Main: PCM24-Mischung, WebSocket + FLAC bzw. RawPCM, 96 kHz Standard). Der Browser-V2-Pfad ist der lokale Monitor/Cue, nicht der Master. WebRTC/Opus nur im Monitor, nie zur PA (R9).
- Betreiberentscheidungen 2026-12-15: (1) DJ-Kanal-EQ Hi/Mid/Low je Pultkanal, immer aktiv, vor eqMONK (AGENTS.md #7). (2) Die sechs Pad-Regler je Deck bilden den Kanalzug eines DJ-Pults ab: Trim, Hi, Mid, Low, Color/Filter, FX-Send. (3) Backend-Main-Mastering ist maßgeblich (AGENTS.md #8). (4) matched-EQ-Entwurf wird Standard, wo er genauer ist. (5) Presets nur auf den SSOT-Frequenzen. (6) Vast: generierende Rollen dürfen bei Bedarf nachgestartet werden; solange die App im Standby läuft, wird auf Abruf gestartet statt dauerhaft gemietet, wenn das günstiger ist – aber nur für Rollen, die in unter 30 s bereit sind; alle anderen bleiben an. **Präzisiert 2026-12-16:** alle Rollen bleiben provisioniert; eine generierende Rolle darf im Standby gestoppt gehalten werden (Instanz gestoppt, nicht gelöscht), wenn sie aus diesem Zustand in höchstens 60 s (Ziel 30–60 s) bereit ist; sonst dauerhaft an (`fleetTiering.ts`, `ON_DEMAND_MAX_READY_SECONDS = 60`). **EQ-Rampentest (2026-12-16, Agent-Entscheid auf Betreiberauftrag):** der Rampentest in `tests/backendMainProcessors.test.ts` prüft die Parameterrampe und läuft mit `design:'rbj'`; matched bleibt Standard, sein Überschwingen (≈0,019) ist Eigenschaft des Entwurfs, nicht der Rampe – keine Toleranz gelockert. (7) Unterstützte Browser: Chrome, Edge, Firefox, Safari (macOS/iPadOS) und Opera; Internet Explorer ist technisch ausgeschlossen (kein AudioWorklet, seit 2022 eingestellt) und bekommt einen Hinweis. (9) Master-Limiter standardmäßig an, Ceiling −1,0 dBFS, Main/PA und Monitor gleich (AGENTS.md #8). (8) TypeScript `strict` ist seit `5ca55767` vollständig aktiv und bleibt an; kein weiterer Stufenplan nötig.
- Betreiberentscheidungen 2026-12-16 (aus `TODO.md` und der Übergabe übernommen): Den Vast-Schlüssel hält der Lifecycle-Worker, nie der App-Server; er mietet bei Ausfall selbst nach. Nach der Nutzung werden alle Instanzen gelöscht. Hedge-Hosts sind standardmäßig aus. Gemessen wird vom Hetzner-Messserver. vis rendert im Pod, Visuals laufen vollautomatisch ohne Bedienung (nur an/aus; kein Strobe, keine Cue-Liste). Time-Stretch: Rubber Band (GPL, privat). Asset-Tagging per Vision-Modell ist freigegeben. Guthaben 10–20 $ reichen. Hörtests, eigene Geräte und Vier-Personen-Test kommen zuletzt.
- Vier Hetzner-Server reichen (Betreiber 2026-12-26): Der Lifecycle-Worker läuft auf edge-1 in eigener Datei (`/etc/audiomonastry-lifecycle/worker.env`), nie auf app-1. Reihenfolge beim Abbau: zuerst die GPUs, dann die Server. Der frühere Toten-Mann-Schalter auf eigenem Rechner entfällt; zweiter Halter des Vast-Schlüssels ist der GPU-Wächter im Portal (Cloudflare-Cron, Kapitel 5, 1c).
- Pausierte Karten (Betreiber 2026-12-30): Eine untätige Abruf-Rolle geht in Pause und bleibt dort, kein Wecken im Takt. Der Lifecycle-Worker fragt alle 2 Minuten nur lesend, ob die Karte bei Vast noch zu haben ist (vergeben = `rentable` falsch und `rented` wahr); ist sie 4 Minuten durchgehend vergeben, verschwunden oder scheitert das Wecken, mietet er sofort Ersatz (Tageslimit und Preisgrenze gelten). Bei Rechnern mit mehreren GPUs kann die Abfrage eine andere Karte meinen; dann greift der Ersatz beim gescheiterten Wecken. Wirksam nur mit `--apply` und für song, music, studio und voice (Betreiber 2026-12-30), Wecken bis bereit gemessen am 2026-12-30: song 43 s (Grenze 60 s), voice 96 s, music 101 s, studio 115 s (Grenze je 120 s).
- Release-Umfang v1.0.0 (Betreiber 2026-12-22): ein Knoten bzw. Koordinator, Main in Stereo, KI beim Start aus (`AI_MODE=off`) und erst nach bestandener Abnahme an.
- Betreiberentscheidungen 2026-12-28: Das App-Zeichen bleibt automatisches Logo in den Visuals. Scheitert ein KI-Auftrag trotz laufender GPU, liefert die App weiter den gekennzeichneten Ersatzklang. Der Portal-Worker ist nur noch Abbau- und GPU-Wächter (Kapitel 5, 1c).
- MIDI ist kein MONK: Einstellungen → MIDI-Runtime → Mapping → Routing → MONK/Transport/Parameter. MIDI/USB bleibt lokal beim DJ.
- 16 Plugin-IDs + 3 Systemmodule (mastergraph/ai/perfor); die Registry ist die einzige Quelle.
- Kein Feature gilt als erledigt, solange es nur im Zustand und nicht im hörbaren Pfad wirkt.
- Ghostuser 5 = `/master-out` (Alias `/ghost/5`, PA) · Ghostuser 6 = `/visual-out` (Alias `/ghost/6`, Beamer); je Ausgang genau ein Gerät.
- Kanalzahl des Mixers: 8 Titelkanäle (zwei Bänke à 4). Die Engine hat 16 Leitungen (`V2_CHANNELS`): `channel1`–`channel8` = Quell-Plugins (`SOURCE_CHANNEL_NUMBERS`), `channel9`–`channel16` = Pultkanäle 1–8 (`desk1`–`desk8`, `DESK_LINE_NUMBERS`). Alle Leitungen starten zu.
- **Pult nur für Titel, Plugins daneben (Betreiber 2026-12-30, ersetzt das „neutrale Pult“ vom 2026-12-22):** Die acht Kanäle mischen Titel, sonst nichts. Plugins haben im Pult-Stand einen eigenen Eintrag `desk.plugins[id]` (`taken`, `level`; `src/core/mixer/deskInputs.ts`) und sind unabhängig von Fader, Crossfader, Solo und Makro-Kanalzug. Halter: hört eigene Plugins immer direkt (Cue-Weg, `usePluginMix.ts`). DJ: übernimmt mit „Übernehmen“ (Leiste `PluginBar.tsx`); eigene Plugins des DJ und freigegebene Drops sind gleich übernommen, Ausschalten hebt die Übernahme auf. Main/PA: Backend-Main mischt übernommene Quellen mit dem Pegel aus der Leiste. Abhören: jedes Gerät rechnet nur seine eigenen Quellen; der DJ bekommt übernommene fremde Plugins per WebRTC zurück, jeder andere den Main des DJ ohne die eigenen Plugins (`mainExtras.ts`), damit sich niemand doppelt hört. Bewusste Grenze: fremde Plugins kommen im Kopfhörer des DJ erst hinter dessen Master-Kette dazu und um die WebRTC-Laufzeit später; Main/PA ist davon nicht betroffen. „Kanal n“ in Befehlen, MIDI und Oberfläche meint immer den Titelkanal.
- **Regler und Quellen im Takt des Tons (2026-12-30):** Alle Quellen eines Geräts liegen im Backend-Main auf einer gemeinsamen Zeitachse (`src/core/audio/backendMainTimeline.ts`); zwei Decks oder Drop-Pad und Titel stehen dort zueinander wie am Pult. Eine Einstellung gilt im Main für den Ton, der mit ihr eintrifft (`server/backendMainSettingsTimeline.ts`, Vorlauf rund 1 s), nicht für den gerade gerechneten; Faderfahrten laufen gleichmäßig (Zwischenstand alle 100 ms). Ausgenommen, also sofort: Main-Pegel (Notgriff) und Widerruf bzw. Aus/An eines Plugins. Übergang von dropMONK: der neue Titel setzt im Audio-Takt auf der Taktgruppe des laufenden ein (gemessen 0,04 ms). Prüfung am Main-Ausgang: `tests/e2e/fader-main.spec.ts`, `tests/e2e/drop-main.spec.ts`.
- **STOP hält alles an (2026-12-22):** Muster, Decks, Titel, Pads und Hörprobe. Der Tonausgang bleibt dabei verbunden; es gibt immer genau einen V2-Sink-Prozessor (Aufbau single-flight).
- EQ (Betreiber 2026-12-29): eqMONK 10 Bänder, masterMONK 15 Bänder mit Vorrang (sein EQ an = eqMONK umgangen), Quelle `shared/eqBands.ts`. Der lokale Monitor hat keinen eigenen EQ (Betreiber 2026-12-02): Cue klingt ohne EQ; der Main-Anteil durchläuft dieselbe Kette wie Backend-Main/PA.
- **DJ-Ansicht (Betreiber 2026-12-23, „kein VirtualDJ-Gefühl“):** Vollbild am mixerMONK (`src/components/mixer/DjView.tsx`) mit zwei Decks, laufenden Titel-Wellenformen samt Beat-Raster, Crossfader und Titelsuche. Nur zweite Oberfläche für denselben Mixer-Stand; Rechte unverändert. Am Handy zeichnet sie in echter Bildschirmbreite (Ausnahme von der verkleinerten Studio-Kopie). Ein Titel hat genau eine Wiedergabe: ▶/■ am Kanal steuern das Deck; wer den Mixer abgibt, dessen Titel enden. SYNC folgt ohne Master dem laufenden anderen Deck.
- **Großansicht (Betreiber 2026-12-30):** Auf Handy und Tablet füllt ein eigenes Plugin den Bildschirm, oben wechselt man zwischen den eigenen Plugins oder zurück ins Studio. Das Studio mit allen Plugins untereinander bleibt Standard. Zuerst drumsamplerMONK, dann recordMONK und die übrigen live gespielten Plugins; selten live bediente bleiben ohne. Regeln: `docs/UI_SPEC.md`, „Großansicht“.
- **Titel laden, hochladen, ziehen (Betreiber 2026-12-23):** Titelliste direkt am Pult und in der DJ-Ansicht (`TitleShelf.tsx`); Ziehen mit Maus und Finger über `deskDrag.ts`, Ziele `data-desk-drop`. Eigene Lieder: Upload `kind=music` → R2 `uploads/music/` + `music_tracks` (ID beginnt mit `music-`), höchstens 250 MB je Datei (Betreiber 2026-12-28). Lange MP3s (> 15 min) erscheinen als Teile zu 10 min (`#teil=k/n`, Bereichsabruf), weil ein dekodiertes Set über 1 GB braucht. Prüfung aller Titel: Workflow-Modus `library-check` (lädt aus R2, dekodiert ganz). Befund 2026-12-23: 244 von 434 `music_tracks.url` zeigten auf Namen von vor dem Umbenennen beim Upload; korrigiert (alte Adresse = `/api/media/r2/` + ID).
- **Anmeldung mit Name (Betreiber 2026-12-23):** Name ist nur Anzeige, keine Berechtigung; persönliche Bedien-Vorlieben je Name im Browser (`PERSONAL_KEYS`), alles andere bleibt auf dem Server.
- DJ-Decks (Zielbild 2026-12-02): jedes Deck hat einen eigenen Abspielkopf mit Position, Rate, Cue-Punkt, Hot Cues und Loops. Tempo-Fader, Jogwheel und Key Lock wirken nur auf das eigene Deck; die globale Master-BPM ändern nur Transport und SYNC-Master. „Key Lock“ bedeutet Tempo ändern ohne Tonhöhe; das Sperren der Projekt-Tonart heißt „Tonart fix“. Das Deck rendert beim Halter, sein PCM geht an Backend-Main.
- Metronom und Count-in (Zielbild 2026-12-02): nur im lokalen Monitor/Cue, nie auf Main/PA; Taktart je Projekt steuert Metronom, SYNC, Quantisierung und Export.
- **Musterlänge bleibt 16 oder 32 Schritte (2026-12-30, vom Betreiber delegiert):** Techno und DJ-Betrieb sind 4/4, dafür passt es genau. Längen für 3/4 oder 5/4 (12/20 Schritte) werden nicht gebaut: Umbau von Engine, Uhr und Session-Format mit Risiko für den Live-Betrieb. Bei 5/4 übernimmt Capture die Schritte 17–20 nicht und meldet das.
- Grenze der Decks: Ein externer Block (SFZ/Instrument) auf demselben Kanal verdrängt die Deck-Stimme; das Deck läuft stumm weiter.
- Undo/Redo (Zielbild 2026-12-02): Verlauf je Plugin, vom Server geführt; nur der aktuelle Halter macht rückgängig.
- KI-Flotte: Provider Vast, 8 Rollen (keine Konsolidierung auf 4, Betreiber 29.11.2026), FLUX/Wan/Trainingsstarter endgültig entfernt (2026-11-13). Zwei Startmodi: „AI simulation“ (Pseudo-GPU, nie Vast) und „AI on“ (Vast-Rollen). Pseudo-GPU ist nur im Simulationsmodus Kandidat.
- **KI-Simulation (Vast aus), Stand 2026-12-22:** `src/core/ai/simulation/` + `server/aiSimulation.ts`, nur auf dem App-Server, ohne Netz. (1) Befehlsverständnis DE/EN über ein kleines statisches Sprachmodell (`services/semantic-lexicon`), Ausgabe durch dieselbe Prüfung wie beim echten Modell; unsicher, verneint oder Wert fehlt → Rückfrage statt Befehl. Gemessen: 116/116 abgestimmte Sätze, Blindsatz im ersten Lauf 36/40 (1 falsch, 3 Rückfragen; `tests/fixtures/blindEvalSet.ts` nie zum Nachstellen benutzen). (2) `audio.analyze`/`classify`/`understand` messen Tempo, Tonart, Lautheit, Spitze und Klangbalance wirklich (ffmpeg, höchstens 180 s, eine Datei gleichzeitig). (3) Alles andere meldet `unavailable`; Festwerte und leere Erfolge sind verboten. Kein Whisper, kein Demucs.
- **Tempo-Erkennung v2 (2026-12-22):** Autokorrelation statt Abstands-Histogramm in `src/utils/audioAnalyzer.ts`; vorher kam ab 120 BPM meist das halbe Tempo heraus. Gespeicherte Analysen werden über `TRACK_ANALYSIS_VERSION = 2` neu gerechnet. Grenze: 174 BPM ohne Achtel-Bass gilt als 87.
- **Privatmodus (Betreiber 2026-12-22):** privates Lernprojekt, Zugang nur mit Zustimmung des Betreibers. `STUDIO_PRIVATE_MODE=on` (Standard im Deploy): ohne Zugang ist als Seite nur `/login` sichtbar, `/impressum` und `/datenschutz` antworten 404, `X-Robots-Tag: noindex`, keine Impressum-Pflicht beim Deploy. `check-impressum.py` prüft dann live, dass alles andere zu ist. Rückweg: Repo-Variable `STUDIO_PRIVATE_MODE=off`, dann gelten die alten Pflichten.
- **Arbeitsstand sichern (2026-12-22):** Session (Redis) und Uploads liegen nur auf app-1. `scripts/hetzner/state-backup.sh` legt sie täglich und vor jedem `fleet-down` (sonst Abbruch) geprüft unter `backups/state/` in R2 ab; `fleet-up` spielt den neuesten Stand ein. Von Hand: `mode=backup-now` bzw. `mode=state-restore`. Leerlauf-Abschaltung: maßgeblich ist app-1 (30 min), sfu/media/edge folgen erst nach 24 h; `mode=fleet-wake` schaltet vorhandene Server wieder ein.
- **iPhone/iPad/Safari (2026-12-22):** WebKit kennt COEP `credentialless` nicht; ohne `require-corp` fehlt `SharedArrayBuffer` und der Ausgangs-Prozessor brach ab (stumm). `server/crossOriginIsolation.ts` gibt WebKit deshalb `require-corp`: Medien müssen vom eigenen Server oder mit CORS/CORP kommen. Gemessen in WebKit 26.5: Pegel 0,4357 wie in Chromium. `navigator.audioSession` macht den Ton vom Stummschalter unabhängig.
- **Bewusste Grenzen Decks und DAW (2026-12-27, gemessen bzw. am Code geprüft):** `decodeAudioData` bleibt der native Browser-Aufruf (7-Minuten-Titel: längste Lücke im Haupt-Thread 86 ms, Ton läuft weiter); ein künftiger Mikrofonpfad im Sampler muss `markRecordingActive()` nutzen. Bluetooth-Verzug wird nicht gegen Main ausgeglichen (das verspätete den Main), die Gerätewarnung nennt ihn. Automation läuft nur mit Halter oder gültiger Delegation, kein Server-Tick; Lane-Pfade sind Listenplätze, die Kanalliste darf deshalb nicht umsortiert werden. WebM/Opus-Aufnahmen bleiben verlustbehaftet; FLAC-Export braucht den Server und schlägt sonst sichtbar fehl. Stem-Pakete ohne ZIP64 (< 4 GiB), Rückblick-Ring 60 s.
- **Key Lock und Loops (Betreiber 2026-12-28):** bis 64 kHz Ausgaberate Rubber Band, darüber WSOLA mit 43-ms-Korn und ±11 ms Suchbereich (Tonhöhe ab 45 Hz auf ±5 Cent, `tests/keyLockStretch.test.ts`); gehörte Stelle weicht dort höchstens ±11 ms ab, im Mittel 0. Ein Hot Cue außerhalb des laufenden Loops beendet ihn wie am CDJ, Reloop holt ihn zurück. Die Piano-Roll ist entfernt.
- **Lautheit und Pegel des Main (2026-12-28):** masterMONK „Lautheit angleichen“ (Vorgabe aus) misst und regelt im Backend-Main vor der Master-Stufe (±12 dB, 2 dB/s, `src/core/dsp/loudnessFollow.ts`); der Monitor fährt den gemeldeten Wert nach. Alle Mitglieder bekommen höchstens zehnmal je Sekunde die Messung des fertigen Main (`waveform-peak`). effectMONK und dspMONK schreiben nur `backendMain`, daraus rechnen Main und Monitor.
- **KI-Ausfall und Kosten (2026-12-28):** ist der Pod weg, antworten Stimme, Geräusch und Song mit 503 `POD_UNAVAILABLE` und das Plugin zeigt es; scheitert nur der Auftrag (502/504/429), kommt der gekennzeichnete Ersatzklang. Kosten je Auftrag = Laufzeit × gebuchter Stundenpreis (`podUsage.ts`, `/api/metrics`), ohne Preis „unbekannt“; keine Abrechnung von Vast.
- **Visuals (2026-12-28):** beim Auflegen zählt die Taktlage des führenden Decks, sonst der Transport (`src/visuals/trackClock.ts`). Ohne Pod laufen dieselben 25 Effekte im Browser des mixerMONK-Halters.
- **Testflotte (2026-12-28):** `wire-dns.py --subdomain` schreibt nur `<sub>` und `www`/`sfu`/`master.<sub>`. Der Deep-Test startet nicht, solange eine Flotte läuft, weil beide dieselben Servernamen tragen.
- **Server-Grenzen (2026-12-27):** Uploads teilen sich ein Speicherbudget (256 MB, `server/uploadMemory.ts`), weitere warten. Wer ein Plugin hält, entscheidet bei HTTP-Aufrufen die signierte Anmeldung (`server/requestIdentity.ts`), nicht der Kopf `x-session-id`. `/master-out` und `/visual-out` bekommen nur Mitglieder und Mixer-Halter, keine Einstellungen. Fehlertexte der KI-Anbieter stehen nur im Log. Ersatzklänge ohne KI tragen das Schlagwort `ohne-ki`.
- **Controller (2026-12-27):** Gelernte MIDI-Zuordnungen wirken studio-weit. Kanalregler schreiben in den Pult-Stand (Main/PA, Anzeige, andere Nutzer), nicht direkt in die lokale Engine; `mixer.*` nur für den mixerMONK-Halter, `worklet.*` nur für den dspMONK-Halter.
- **Transportposition (2026-12-27):** eine Quelle, `audioEngine.getTransportPosition()` (16tel ab Takt 1 samt Tempo-Map; beim Halter aus der Worklet-Uhr, sonst aus der gemeinsamen Phase). `Tone.Transport.seconds` nicht verwenden: diese Uhr läuft seit dem Audiostart.
- **Aufnahme und Tempo (2026-12-29):** Eine Take-Lane gehört zu Bereich **und** Tempo der Aufnahme; anderes Tempo ergibt eine eigene Lane. Comp-Wahl je Takt oder je Schlag. Punch rechnet über `audioEngine.audibleTransportStart()`, auch ohne eigenen Transport. Tempo-Rampen sind normale Wechsel, einer je Takt (höchstens 32); der Audio-Thread kennt keine Rampen. Im Stem-MIDI fehlen Steps, deren Kanal im Mitschnitt stumm blieb. Pads und Drums sind One-Shots ohne Note-Off; CC und Pitchbend nimmt nur instrumentMONK auf, weil nur er sie umsetzt.
- **Regler angeschlossen (Betreiber 2026-12-29):** masterMONK Input, Low Cut (10 Hz = aus), Tilt, Attack und Release wirken auf Main, Monitor und Export (`src/core/dsp/masterTone.ts`, `backendMainLimiter.ts`); Vorgabe ist das Preset „Neutral“, Öffnen ändert den Klang nicht. dspMONK Kompressor und Limiter laufen je Quelle ohne Latenz (`src/core/dsp/sourceDynamics.ts`, Abschnitt `dsp.backendMain`), im Main und im Monitor. Ceiling und Stärke bleiben beim Export: der Main hält fest −1 dBTP.
- **Mastering-Kette (Betreiber 2026-12-29):** Reihenfolge im Main: eqMONK oder masterMONK-EQ → dspMONK (`suite`) → masterMONK (`suite`) → fester Limiter −1 dBTP. Eine Rechnung für Main, Monitor und Export (`src/core/dsp/masterSuite.ts`, Einstellungen `masterSuiteSettings.ts`), latenzfrei, neutral bitgleich. Stand je Plugin im Abschnitt `suite`.
- **Lautsprecher-Ausgang (Betreiber 2026-12-29):** dspMONK `output` wirkt nur auf `/master-out`. Der Server schickt den Stand und die FIR-Dateien (Studio-Speicher `dsp_fir_<id>`) über die Main-Verbindung an das PA-Gerät (`server/speakerOutput.ts`); dort rechnet `src/core/dsp/speakerEngine.ts` im Worklet `speakerProcessor`. Eigener Schalter, unabhängig vom Modus von dspMONK (Schutz der Hochtöner). Weichen, FIR und Phase wechseln nur im Stummen; fehlt etwas, bleibt der Ausgang still. Hat das Gerät weniger Ausgänge als eingestellt, fehlen die übrigen, mit Hinweis. Linearphasig kostet 43 ms (angezeigt), sonst 0 ms. Last mit 8 Kanälen bei 96 kHz auf dem Entwicklungsrechner: IIR 1 %, linearphasig 19 %, dazu 65 536 Taps Raumkorrektur 27 % (`src/core/dsp/liveFir.ts`). Lehnt das Gerät die Main-Rate ab, rechnet die Seite fortlaufend um und zeigt es an.
- **dropMONK (Betreiber 2026-12-29):** erzeugt selbst verschiedene Drops und legt sie dem DJ (mixerMONK-Halter) als Vorschlag vor; erst dessen Ja spielt sie. Zwei Arten: vorhandene Spuren auf ein anderes Lied setzen, oder ein laufendes Lied mit einem Drop teilen (davor, Drop, danach geht es weiter). Drops haben eigenen Klang bzw. laufen über das Pult des DJ; dropMONK verstellt nie Regler fremder Plugins.
- **syntisamplerMONK (Betreiber 2026-12-29):** ein Klangerzeuger (`src/core/instrument/synti/`) im V2-Worklet auf `channel4`; Monitor und Backend-Main bekommen dieselben Samples. Bis zu 4 Schichten je Klang (Analog, Wavetable, DX7, Granular, Sample), 32 Sampler-Pads (Slice, Loop, Reverse) und 16 MPC-Pads. 10 Noten gleichzeitig, bei 4 Schichten 8; Klänge bis 120 s. Muster laufen im Worklet und folgen Main. Nur eigener Code und eigene Presets, keine Klänge, Namen oder Oberflächen fremder Produkte; DX7-Bänke (`.syx`) lädt der Nutzer selbst. Den WASM-Synth gibt es nicht mehr.
- **voiceMONK und songMONK (Betreiber 2026-12-29):** ▶ hört nur der Halter. Jede Erzeugung liegt in der Session zum Abruf durch den DJ bereit und wird in die Bibliothek (Datenbank) kopiert.
- **„Für den DJ“ (2026-12-29):** Drops, Stimmen und Songs gehen über eine gemeinsame Liste in der Session (`server/djHandoff.ts`, flüchtig, ein Koordinator). Vorschlagen darf der Plugin-Halter oder dessen gültige Delegation, freigeben nur der mixerMONK-Halter, einmalig. Offene Drops verfallen bei Titelwechsel, bei dropMONK „Aus“ oder nach 10 Minuten; Audio bleibt höchstens 12 Stunden (40 Stück) in der Liste, die Bibliothekskopie bleibt. Ein Drop ersetzt ein Stück des laufenden Titels oder spielt auf der Leitung von dropMONK; diese und die Titelkanäle liefert im Main nur der Mixer-Halter (`deskContributor`), nicht der dropMONK-Halter.
- **KI-Modus eqMONK und dspMONK (Betreiber 2026-12-29):** entfällt, dort gibt es nur Aus und An. aiMONK darf jeder nutzen und damit alles steuern, was er selbst hält.
- **„KI aus“ (Betreiber 2026-12-29):** schaltet auf den lokalen Ersatz (`pseudo-gpu`, simuliertes KI-Backend) statt auf Ablehnung und bricht laufende bezahlte Aufträge ab. Visuals haben einen eigenen Schalter im Kopf, unabhängig von der übrigen KI. Der vis-Pod startet deshalb mit diesem Schalter und nicht mehr automatisch mit der Session (Ausnahme: ein DeReverb-Auftrag bei „KI an“); bei „KI aus“ wird vor seinem Start das Guthaben geprüft. Fehlt beim Serverstart das Guthaben, läuft ebenfalls der lokale Ersatz. `AI_MODE=off` bleibt der harte Not-Aus und sperrt auch Visuals.
- **Rechte (Betreiber 2026-12-29):** An, Aus, Start und Stopp nur für Plugins, die man selbst hält. KI-Betriebsart, Flotte und Visuals schaltet nur der mixerMONK-Halter. Ein kurzer Verbindungsabriss lässt die KI-Delegation 25 s bestehen, wie den Halter.
- **Weitere Entscheidungen (Betreiber 2026-12-29):** Vis-Agent wird fertig gebaut und steuert die Visuals; der alte Bild- und Video-Code und `/api/ai/agent/runs` entfallen. Kompressor vor dem Main-Limiter bleibt. Macro 2 bleibt anfangs auf 0.
- **Visuals-Regie (2026-12-29):** läuft regelbasiert in der Vorschau des Mixer-Halters (`src/core/visual/visDirection.ts`); ein Look für Vorschau, `/visual-out` und vis-Pod. Handeingriffe gelten 60 s. Das Sprachmodell hilft nur auf ohnehin laufenden Rollen über `/api/visual/director`, höchstens 60 Fragen je Stunde, und weckt nichts. Der vis-Pod bekommt beim Start neun Clips der eigenen Bank (Server wählt, kurzlebige Lese-URLs); Stil, Effekte, Standzeit und Schnitte wirken dort, die Szenenwahl nach Energie und Stimmung nicht. `am.visuals.direction` setzt nur der Mixer-Halter. Details: `docs/VIS_AGENT.md`.
- **Verbindung zwischen Geräten (2026-12-29):** ein Aufbau, der nach 10 s weder gelingt noch scheitert, gilt als Ausfall und wird erneuert (`connectionRecovery.ts`); gehen alle ICE-Kandidaten verloren, meldet der Browser selbst nie einen Ausfall. Ein doppelt gemeldeter Ausfall zählt als ein Versuch, nur eine Seite baut auf.
- KI ist per Einstellung abschaltbar; dann laufen nur die Hetzner-Server und kein GPU-Aufruf.
- Kostenrahmen: GPU-Flotte ≤ 10 €/h (Betreiber 2026-12-30, vorher 8; ≤ 2 €/h je GPU, Betriebsziel 5–7,5 €/h) zuzüglich Hetzner (rund 0,22 €/h), Storage/Snapshots ≤ 5 €/Monat, max. 5 Hetzner-Server, 50 € je Testsession (R5). Löschen statt Stoppen ist Standard.
- Locks und Delegation: B2B-Lock je Plugin, mixerMONK immer an mit genau einem Halter; R5-Delegation nur mit einem Koordinator. Redis-Freigabe und -Übergabe laufen atomar (Lua); Delegation und DJ-Übernahme sind bei geteiltem Lock-Backend fail-closed gesperrt.
- Quellen und Grenzen (Abgleich mit DJ-, DAW- und EQ-Software, 2026-11-16, bestätigt 2026-12-02): Keine Streaming-Kataloge (Spotify, Apple Music, TIDAL) als Quelle für Stems, Bounce oder Aufnahme (DRM, Nutzungsbedingungen). Kein Hosting fremder VST3/AU-Plugins und keine systemweiten Eingriffe oder exklusiven Treiber; die App läuft im Browser. Datensätze Dritter (z. B. AutoEQ, OPRA) erst nach Eintrag in `docs/LICENSE_EXTERNAL_RESOURCES.md`.
- Filter und Latenz: Standard sind latenzfreie IIR-Filter (Minimum Phase). Filter mit eigener Latenz (Linear Phase, lange FIR) nur mit gemeldeter und ausgeglichener Latenz (PDC), bevorzugt im Offline-Bounce (Live-Mandat, AGENTS.md 1.3).
- Wartungsschalter `KILL_SWITCH`/`MAINTENANCE_MODE`: beim Start gelesen, sperrt `/api/*`, neue Socket-Verbindungen und Pod-Wake; bestehende Sockets bleiben (Details `docs/OPS_RUNBOOK.md`).

**Prüfketten**
- Baseline: `npm run verify` (typecheck, lint, test, test:python, security, audio:gate, audit:rt:gate, test:rls, check:deadfiles, audit:deep:static, verify:summary).
- Audio: `npx playwright test tests/e2e/v2-live.spec.ts --headed`, `node scripts/asset-gate.cjs`, `node scripts/visual-monk-gate.cjs`.
- Visual/Main-Out: `node scripts/visual-out-gate.cjs`, `node scripts/master-out-gate.cjs` (live, Betreiber).
- Release: typecheck, lint, test, security, build, Live-Gates (vier Nutzer, 2.1, KI).

**Definition of Done je GPU-Rolle** (ersetzt das frühere Prozentraster, aus `vasttodo.md` §5):
D1 Image gebaut und Digest attestiert · D2 Gewichte in R2 mit SHA256 · D3 Start-Inferenz auf echter Vast-GPU · D4 `/ready` + `/models` auf Vast ok, alle Modelle geladen · D5 in der App verdrahtet und aufrufbar · D6 im gemeinsamen Lauf live erreichbar.
Status: `PLANNED` → `BUILD_READY` (D1+D2) → `GPU_VERIFIED` (D3+D4) → `APP_CONNECTED` (D5) → `PRODUCTION_READY` (D6 + Produktionstest). Aktueller Stand je Rolle: `TODO.md`, Abschnitt 4.

**Leitplanken der KI-Flotte** (aus `vasttodo.md` §7): keine neuen Modelle oder Rollen vor stabilem Betrieb; keine Modellwechsel oder Pin-Änderungen ohne dokumentierte Identität; kein Hugging-Face-Inference-Endpoint; CPU-Fallback zählt nie als GPU-Nachweis; fehlt bei eingeschalteter KI ein Pod, meldet die App einen klaren Fehler (`POD_UNAVAILABLE`, HTTP 503) und nie einen Platzhalter als Erfolg (Betreiber 2026-12-26; Platzhalter nur in „AI simulation“); keine Schlüssel in Chat oder Repo; TLS-Prüfung nie abschalten; keine Live-Läufe ohne ausdrückliche Betreiberfreigabe.


---

## 3. Server-Flotte (Hetzner)

*Quelle: `docs/SERVER_FLEET.md`.*

### Aktueller Bestand (Runde8 aktualisiert, 2026-11-14 UTC)

**GPU-Gesamtzahl: unbekannt.** Dies ist die einzige kanonische Angabe zum
aktuellen GPU-Gesamtbestand. Fehlender Zugang ist kein Nachweis von null GPUs.
Der historische Zugangsbefund unten gilt für Runde2; Hetzner ist durch die
authentifizierte Runde8-Inventur am Dokumentende aktualisiert. Vast-/RunPod-
Bestand und tatsächliche Provider-Gesamtkosten bleiben unbekannt.

Beleg: `docs/audit/A1_INVENTORY.md`, `EVIDENCE_REGISTRY.json`:
`R2-A1-ACCESS`, `R2-A1-PROVIDER-SKIPS`, `R2-A1-TOOL-1` bis `R2-A1-TOOL-3`.
Die benannten Provider-ENV-Variablen und der SSH-Agent fehlen; die separate
PRAIN-Umgebung antwortet mit MCP -32603. A1-Übergabe:
`8d8a578d1e45c4102620a82502310c996d288069`,
`1b9ec91ad4e3623fcd8a5a2172ed656c1ab92bdb`.
Numerische Bestands-DoD bleibt bis zur authentifizierten Inventur blockiert.

### Konfiguration und Soll-Rollen (kein Live-Inventar)

GPU-Provider: `vast` laut `deploy/gpu-provider.json`; Dispatcher:
`scripts/gpu-pods.py`. Rollen-/Modellauswahl: `deploy/gpu/pod-fleet.json`
und `services/audiomonastry-ai-runtime/model_manifest.json`.
Die konfigurierte Grenze beträgt 10 EUR/h, ohne Hetzner und Supabase;
sie beweist weder tatsächliche Kosten noch laufende Instanzen.
Start-/Readiness-Bedingungen: [AI_FLEET_STARTPLAN.md](AI_FLEET_STARTPLAN.md).

#### Rollen + Servertypen der Hetzner-Provisionierung

`scripts/hetzner/provision-fleet.sh` liest `FLEET_TYPE_<ROLLE>`; die Fallbacks sind
Konfiguration, keine Aussage zu vorhandenen Hosts.
`tests/test_hetzner_scripts.py::ServertypRollenDriftTest` prüft den Abgleich.

| Rolle | Knotenname | Typ-Override (Env) | Fallback | Zweck |
|---|---|---|---|---|
| `app` | `audiomonastry-app-1` | `FLEET_TYPE_APP` | `cx43` | Caddy + API + Signaling + master-player + TURN (keine Floating-IP; die letzte wurde am 2026-12-23 freigegeben) |
| `sfu` | `audiomonastry-sfu-1` | `FLEET_TYPE_SFU` | `cx33` | mediasoup-SFU (RTP 40000–40099) |
| `media` | `audiomonastry-media-1` | `FLEET_TYPE_MEDIA` | `cx43` | R2-Sync-Worker + Audio-Streaming-Cache + Mediendaten auf lokaler NVMe |
| `edge` | `audiomonastry-edge-1` | `FLEET_TYPE_EDGE` | `cx23` | Monitoring-Stack (nur der Stack)


### Historie und Grenzen

Der alte Text dieses Dokuments enthielt unterschiedliche, datierte Hetzner-
und RunPod-Planstände sowie historische Messungen. Das unveränderte Original
steht als neuer Archivbeleg `R2-A2-HISTORY-SERVER-FLEET` in
`EVIDENCE_REGISTRY.json` (Quelle: `git show 8a2f1f9:docs/SERVER_FLEET.md`).
Diese Historie ist keine aktuelle Betriebsspezifikation.

Spätere historische Migrationstests und Cleanup-Beobachtungen:
[VAST_MIGRATION_STATUS_2026-11-11.md](VAST_MIGRATION_STATUS_2026-11-11.md),
[VAST_ON_DEMAND_BETRIEB_2026-11-12.md](VAST_ON_DEMAND_BETRIEB_2026-11-12.md).
Sie ersetzen die aktuelle authentifizierte Inventur nicht.
DNS allein belegt weder Eigentümer, Container, GPU-Zahl noch App-Gesundheit.
HTTPS-Prüfungen und verbleibende Domain-Defaults: [audit/A2_DOC_RECONCILIATION.md](audit/A2_DOC_RECONCILIATION.md).

### Runde 7 — belegte Hetzner-Tarifauswahl (2026-11-13, hel1)

Beleg `R7-P1-SERVER-TYPES-AND-RATES`, authentifizierte GETs auf `/servers`,
`/server_types`, `/pricing`, `/locations`. Der zugängliche Projekt-Scope enthält
aktuell **keine Server**; dies aktualisiert ausschließlich den Hetzner-Projektbefund,
keinen anderen Provider-/GPU-Bestand. Keine Provisionierung in Runde7.

Die vier physischen Rollen sind app/sfu/media/edge. Origin, API-Signaling und
master-player sind gemeinsam auf app vorgesehen; der Code definiert keine vier
separaten Server Origin/SFU/Master/Signaling. Diese Zuordnung wird nicht umgebaut.
Die Originalfallbacks bleiben unverändert (`provision-fleet.sh:44–47`,
`portal-worker/src/index.js:31–34`, ursprüngliche Tabelle oben).

| Physische Rolle / logische Dienste | Typ aus Code | Verfügbar hel1? | Tatsächlicher Typ | Gewählte Ausweichvariante | Brutto EUR/h |
|---|---|---|---|---|---|
| app: Origin + Master + Signaling | cx43 (`scripts/hetzner/provision-fleet.sh:44`) | nein | keiner, unprovisioniert | cpx42 | 0,112455 |
| sfu: RTP-SFU | cx33 (`scripts/hetzner/provision-fleet.sh:45`) | nein | keiner, unprovisioniert | ccx23 | 0,139230 |
| media: Cache/R2-Sync | cx43 (`scripts/hetzner/provision-fleet.sh:46`) | nein | keiner, unprovisioniert | cpx42 | 0,112455 |
| edge: Monitoring | cx23 (`scripts/hetzner/provision-fleet.sh:47`) | ja | keiner, unprovisioniert | cx23, unverändert | 0,010472 |

Alle ausgewählten Typen sind im abgefragten Angebot für hel1 verfügbar.
app/media: cpx42 hat wie cx43 x86/16GB/8vCPU, zusätzlich320GB Disk.
SFU: ccx23 bietet4 dedizierte vCPU/16GB/160GB statt nicht verfügbarem
cx33 mit4 geteilten vCPU/8GB/80GB; keine Annahme gemessener SFU-Latenz daraus.
Monitoring bleibt beim konfigurierten cx23. Auswahl verändert keine Provisionierungs-
Defaults und stellt keine bereits gebuchten Instanzen dar. Verfügbarkeit ist eine
Momentaufnahme. Vor einer späteren Provisionierung Angebot erneut berücksichtigen;
in dieser Runde wird nichts angelegt.

R_echt (vom Betreiber so benannte **Tarifsumme**, keine Istkosten) =
0,112455+0,139230+0,112455+0,010472 = **0,374612 EUR/h**.
R_guard = R_echt×1,5 = **0,561918 EUR/h**.
7h×R_guard = **3,933426 EUR <50 EUR**. Prüfung bestanden.
Zusätzlich vier primäre IPv4 wären zusammen0,003808EUR/h; selbst mit darauf
angewandtem1,5-Faktor ergäben sich3,973410EUR/7h. Das ist separat ausgewiesen,
nicht unbemerkt in die verlangte Typensumme eingerechnet.
Snapshots/Volumes, Mehrtraffic, GPU- und andere Dienste sind nicht Teil dieser
vier Servertyp-Tarife. Der Puffer ist eine Rechenobergrenze für diesen Scope,
keine attestierte vollständige Providerrechnung.
Maschinenlesbar: `deploy/live-audit-cost-bound.json`, Preis-/Inventarhash dort.

### Runde8 — tatsächlich erstellte Hetzner-Server

Alle vier in hel1, API-SSH-Key-ID132582018; öffentliche Adressen:

| Rolle | Server-ID | Typ | IPv4 | nachgewiesener Dienst |
|---|---|---|---|---|
| app | 176040173 | cpx42 | 135.181.111.103 | HTTP8080 /api/health200 |
| sfu | 176040174 | ccx23 | 135.181.251.14 | HTTP8080 /api/health200, SFU ready |
| media | 176040175 | cpx42 | 77.42.8.166 | Node-Exporter9100 /metrics200 |
| edge | 176040176 | cx23 | 204.168.157.44 | Node-Exporter9100 /metrics200 |

Origin/SFU aus Repo-Compose, Quellcommit f5538c6. Keine Behauptung, dass der
spätere Runde8-Monitorcode dort deployt ist. Media ist noch kein geprüfter
R2-Sync-/Streaming-Cache; Edge nur Monitoring. Lokale CloudInit-Healthchecks
und externe HTTP-Prüfungen belegt in r8-data/remote-health-current.json.
Direkter SSH-Zugriff aus dem Workspace scheitert mit Connection refused;
Installation erfolgte über CloudInit-Rebuild der frischen eigenen Server.
Keine DNS-/TLS-/Cloud-Firewall-API-Änderung. Server bleiben beauftragt in Betrieb.
Tarifsumme und R_guard siehe Runde7; keine gemessene Istkostenabrechnung.

---

## 4. KI-Flotte (Vast): Konfiguration, Startbedingungen, Konstitution

### 4.0 Konstitution

*Quelle: `docs/INFRA_KONSTITUTION.md`.*

> Audit-Abgleich 2026-12-02: Der Titel lautete historisch „RunPod-Infrastruktur-Konstitution“. Wo unten „RunPod“ steht, gilt die Regel für den konfigurierten GPU-Provider (Vast). Die 8-EUR/h-Grenze gilt für die GPU-Flotte ohne Hetzner/Supabase; die 10-EUR/h-Grenze im README ist die Gesamtgrenze inklusive Hetzner.

**Einzig gueltige GPU-Konfiguration:** [pod-fleet.json](../deploy/gpu/pod-fleet.json). **Einzig gueltige aktive Modell-Registry:** [model_manifest.json](../services/audiomonastry-ai-runtime/model_manifest.json). Acht Rollen auf acht GPU-Instanzen.

**Neue harte Kostenregel: maximal 8,00 EUR/h fuer alle RunPod-Instanzen ZUSAMMEN**, einschliesslich budgetiertem Steuerfaktor und Kostenpuffer. Keine USD/h-Grenze je einzelne GPU. Vor Start reale RunPod-Angebote kontrollieren und GPU-Test-Gates bestehen; GPU-Verfuegbarkeit ist nicht garantiert.

Hetzner App, SFU, Medienserver, Edge, R2 und Supabase bleiben unveraendert.

*Quelle der folgenden Abschnitte: `docs/AI_FLEET_STARTPLAN.md`.*

Abgleich: 2026-11-13 UTC. Aktueller Produktionsbestand ausschließlich in
[SERVER_FLEET.md](SERVER_FLEET.md). Kein Start und keine Infrastrukturänderung
wurde im Rahmen dieses Abgleichs ausgeführt.

> **Stand 2026-12-02 (Audit-Abgleich):** Maßgeblich ist allein `deploy/gpu/pod-fleet.json`. Seit der Betreiberentscheidung S1 vom 29.11.2026 (vasttodo.md 2.12) gibt es **21** eindeutige Modell-IDs: `universr` ist entfernt, `mel-roformer-dereverb` liegt auf studio, vis hat keine Modelle. Die Tabellen mit 22 Einträgen und `universr` weiter unten sind **historisch** (Runde 4/5).

### Konfigurationsquellen

- `deploy/gpu-provider.json`: Provider `vast`, globale Regionssuche, 10 EUR/h
  Gesamtgrenze ohne Hetzner/Supabase, höchstens 28 Minuten Testlauf,
  Runtime-Übernahme erst nach Readiness.
- `deploy/gpu/pod-fleet.json`: Rollen und Modellzuordnung.
- `services/audiomonastry-ai-runtime/model_manifest.json`: Modellidentitäten.
- `scripts/gpu-pods.py`: aktiver Provider-Dispatcher. Die frühere RunPod-
  Starttabelle mit festen Immer-an-Triggern ist keine aktuelle Spezifikation.

Die Dateien beschreiben Konfiguration, keine nachgewiesene Produktion. Der
Planer kann Provider-Abfragen ausführen und lokalen Controller-State schreiben;
sein Aufruf ist keine rein lokale Live-Inventur.

### Vor einer gesondert autorisierten Inbetriebnahme

Gewichte, gepinnte Images, frische Angebote, vollständige Kosten einschließlich
Transfer sowie Secrets prüfen. Private Runtime-Adressen erst nach
authentifizierter Readiness und exaktem geladenem Modellinventar übernehmen;
anschließend echte Inferenz mit normalen Handler-Defaults und den separaten
Chromium/NVENC-Nachweis prüfen. Ein Containerstatus genügt nicht.

Der datierte Migrations-/Testverlauf steht in
[VAST_MIGRATION_STATUS_2026-11-11.md](VAST_MIGRATION_STATUS_2026-11-11.md);
Betriebskonzept und historische Bereinigungen in
[VAST_ON_DEMAND_BETRIEB_2026-11-12.md](VAST_ON_DEMAND_BETRIEB_2026-11-12.md).
Frühere Buchungen und Cleanup-Meldungen belegen keinen heutigen Accountbestand.


### Runde4 – historische8/7/22 und konkrete Bestätigungsvorlage (2026-11-13)
Keine Provisionierung. Belege `R4-P3-*`. Historische vollständige Matrix: `475f5c63712e0a2b7259f0b7bdce9a75e06e7822`. Acht Rollen-SSOT in0ad9ffd,22 zugewiesene eindeutige Einträge in603a27f, bereinigtes22er-Manifest ohne alte Generatoren in5d85488, sieben immutable Digestbindungen in475f5c6, providerneutraler Pfad ineb672f9. Die heutige Rollen-/Modell-/Revisionsbelegung stimmt damit überein. Keine künstlichen Ersatzmodelle nötig.
**Zählung:**8 Instanzen,7 logische native Zielimages,22 eindeutige Manifest-IDs,23 Rollenladungen. ACEshared wird in voice/music geladen und nur einmal gezählt. dsp-analysis ist ein CPU-DSP-Paket ohne neuronalen Checkpoint; BasicPitch ist CPU-ONNX. Das sind ausdrücklich nicht22 GPU-Checkpoints.
### Acht Slots zur Bestätigung

| Instanz | Rolle | Zielimage | Exakte Manifest-IDs | FLUX/Wan / Ersatz |
|---|---|---|---|---|
| 1 | brain | I1 | `qwen38-27b-fp8` | nicht betroffen; kein Ersatz |
| 2 | ears | I2 | `moss-music-8b-instruct`, `clap-music`, `beat-this`, `songformer`, `dsp-analysis`, `basic-pitch` | nicht betroffen; kein Ersatz |
| 3 | voice | I3 | `qwen3-tts-17b`, `qwen3-tts-voicedesign`, `moss-soundeffect-v2.0`, `acestep-v15-xl-base`, `acestep-v15-shared` | nicht betroffen; kein Ersatz |
| 4 | music | I3 | `acestep-v15-xl-turbo`, `acestep-5hz-lm-4b`, `acestep-v15-shared` | nicht betroffen; kein Ersatz |
| 5 | studio | I4 | `sonicmaster`, `bs-roformer-sw-6stem`, `mvsep-mega-53`, `mel-roformer-bve`, `universr`, `mel-roformer-dereverb` (Audio-Restaurierung, 2026-11-17 aus vis umgezogen) | nicht betroffen; kein Ersatz |
| 6 | audio-brain | I5 | `qwen3-4b` | nicht betroffen; kein Ersatz |
| 7 | song | I6 | `yue2-3b` | nicht betroffen; kein Ersatz |
| 8 | vis | I7 | keine Modelle: Live-Visual-Renderer (Chromium + ffmpeg/NVENC), siehe `docs/VIS_RENDERER_PLAN.md` | Renderer-Rolle (`renderer: true` im Manifest) |

**vis nur auf ganzen Rechnern (2026-12-28):** Zwei Hosts mit 1 von 8 Karten (102319, 147131) hatten kein NVENC, die ganzen Rechner 17898 und 142718 schon. `scripts/vast-fleet-plan.py` verlangt für vis `gpu_frac = 1`.

**Auslastung und Kosten je Auftrag (Generalprobe 2026-12-28, Lauf 52388410428):** Kosten = Laufzeit × Mietpreis, ohne Leerlauf und Kaltstart. vis lieferte keine Messwerte.

| Rolle | Karte | €/h | VRAM-Spitze | GPU Ø / Spitze | teuerster Auftrag |
|---|---|---|---|---|---|
| audio-brain | RTX 3090 | 0,31 | 9,5 GB | 29 / 100 % | App-Executor 0,41 ct |
| studio | A100 SXM4 | 1,42 | 19,4 GB | 32 / 100 % | Stems trennen 0,48 ct |
| brain | RTX 6000 Ada | 0,70 | 38,0 GB | 43 / 100 % | Text erzeugen 0,24 ct |
| ears | A40 | 0,65 | 22,5 GB | 21 / 85 % | MOSS-Music 0,07 ct |
| voice | A40 | 0,67 | 35,0 GB | 43 / 98 % | Sprache 0,29 ct |
| music | A100 PCIe | 0,45 | 20,4 GB | 18 / 63 % | Planer 0,17 ct |
| song | RTX PRO 4500 | 0,45 | 8,9 GB | 53 / 99 % | Song 0,44 ct |

### Sieben native Zielimages und historische Herkunft

**Diese Zielidentitäten sind geplant, nicht gebaut oder als pullbar attestiert.** Native Output-Digests sind unbekannt. Tagform: `ghcr.io/kainplanmusic/audiomonastry-ai-runtime-vast:<role>-f551f689d55a0564052928be41b971f5d5a2f575`, bestehende Recipe `services/audiomonastry-ai-runtime/Dockerfile.vast`. Die folgenden historischen Digests sind ausschließlich Herkunft/aktuelle Buildinputs, **keine startfreigegebenen nativen Images**. Opake Inhalte wurden nicht inspiziert; besonders I7 ist nicht aufgrund seines Namens als generatorfrei oder als laufender Renderer bewiesen. M2 bleibt offen. Unzulässige alte Inhalte verlangen sauberen nativen Neubau, keine Wiederherstellung von FLUX/Wan.

| Image | Rollen | geplantes natives Tag-Suffix | historischer Basis-Digest |
|---|---|---|---|
| I1 | brain | `brain-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:a6250cbcca6e2b0a8c1d054664d77dc79890ce625ab943b5950625a349e56fbd` |
| I2 | ears | `ears-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:59d39cdf86c3c0c18e58169a46f3bdd569c546ea28afa4d5444704ffa2bc0703` |
| I3 | voice, music | `voice-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:af5c29843a962150469632bfdc6efc035539d3cd88cf53b7776fa6144adbff4b` |
| I4 | studio | `studio-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:e6824ff420bf73574236c51ed2ec946ec332737a2a5881ac03c61afd2ddb330e` |
| I5 | audio-brain | `audio-brain-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:be8316d6b572a303839420914d0b0dbdc119fd81debf2dd397097634cfa4dff8` |
| I6 | song | `song-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:40f724c3648b1b3528cb330ff86a6b65c6f8389b51b0da55f88af1bc05e3132b` |
| I7 | vis | `vis-f551f689d55a0564052928be41b971f5d5a2f575` | `sha256:bb500964583d7e0e793316205831553a6b8625c4396d8ae5447866c6c9734a19` |

Slot8 heißt historisch vis, aber UniversR erledigt Audio-Upsampling und mel-roformer-dereverb Audio-DeReverb. Der Drei-Dateien-Check (`R4-P3-VIS-RENDERER-BOUNDARY`) liefert keinen laufenden Produktionsrenderer: vast_start delegiert den Supervisor; vast_app bietet eine Renderdiagnose, kein attestiertes dauerhaftes Renderer-Servicebinding. Genau ein vorhandene-Medien-Renderer bleibt Betreiberziel; eine Modellliste allein beweist dessen Start nicht.

### Entfernte Legacy-Slots bleiben entfernt

| Frühere Metadatenrolle | entfernte IDs / Funktion | Ersatzvorschlag |
|---|---|---|
| imageHq | flux1-dev | keiner; kein Bildgenerator |
| videoReal | wan22-t2v-a14b | keiner; kein Videogenerator |
| videoAbstract | ltx-video-13b | keiner; kein Videogenerator |
| Trainingsstarter | ausgemusterter Workflow, kein zusätzlicher Modell-/Instanzslot | keiner |

Diese Legacy-Rollen gehören nicht zur bereits bereinigten8/7/22-Matrix. Kein Platzhalter, keine Wiederbelegung.

### Exakte22 Identitäten und Revisionen (historisch, Stand Runde 4/5 – aktuell 21 IDs, siehe Hinweis oben)

| ID | Repository | Revision | Rolle(n) |
|---|---|---|---|
| `acestep-5hz-lm-4b` | `ACE-Step/acestep-5Hz-lm-4B` | `0a3ec94b557aea7d508da38b31cfe7341f6ff737` | music |
| `acestep-v15-shared` | `ACE-Step/Ace-Step1.5` | `19671f406d603126926c1b7e2adc169acbcade22` | voice, music |
| `acestep-v15-xl-base` | `ACE-Step/acestep-v15-xl-base` | `220c1166efbdd9583eafcb12eb160594bbfcb241` | voice |
| `acestep-v15-xl-turbo` | `ACE-Step/acestep-v15-xl-turbo` | `d4a0b288b83ebb7e25a8c0b32c573c22e134e8ee` | music |
| `basic-pitch` | `spotify/basic-pitch` | `9991303bba609a3b93089d13ec80d1d495083596` | ears |
| `beat-this` | `CPJKU/beat_this` | `ad7974846029835307ba19a3d5cefbf40b243041` | ears |
| `bs-roformer-sw-6stem` | `FractalSurfer/BS-RoFormer-SW-6stem` | `2b98254b19bdab07ce225d884ec4aa9dd8aafce1` | studio |
| `clap-music` | `laion/larger_clap_music` | `a0b4534a14f58e20944452dff00a22a06ce629d1` | ears |
| `dsp-analysis` | `libAudioFlux/audioFlux` | `cpu-only` | ears |
| `mel-roformer-bve` | `Gonzaluigi/Mel-Band-Roformer-BVE-Gonzaluigi` | `c73a679a87e568133b7e7387f58c9d3186a51ad4` | studio |
| `mel-roformer-dereverb` | `anvuew/dereverb_mel_band_roformer` | `cef05ad2b5b3145ea5c149d3ad5d1f8439b34d06` | vis |
| `moss-music-8b-instruct` | `OpenMOSS-Team/MOSS-Music-8B-Instruct` | `fce7f8304e96cc2d3398b8106456cbb2ecec3139` | ears |
| `moss-soundeffect-v2.0` | `OpenMOSS-Team/MOSS-SoundEffect-v2.0` | `e35df4d82fbe87fcd5d14e5d100e349c0c3c076d` | voice |
| `mvsep-mega-53` | `ZFTurbo/Music-Source-Separation-Training` | `ea7eb9c20ea0e3f94368a30fc1654b51cdd55789` | studio |
| `qwen3-4b` | `Qwen/Qwen3.5-4B` | `851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a` | audio-brain |
| `qwen3-tts-17b` | `Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice` | `0c0e3051f131929182e2c023b9537f8b1c68adfe` | voice |
| `qwen3-tts-voicedesign` | `Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign` | `5ecdb67327fd37bb2e042aab12ff7391903235d3` | voice |
| `qwen38-27b-fp8` | `Qwen/Qwen3.8-27B-FP8` | `017b9c7af6b5689d5dd426a76e0bc077eb5ca20a` | brain |
| `songformer` | `ASLP-lab/SongFormer` | `a75880ed1b7375ac71860ec6c4fc9c899cf99515` | ears |
| `sonicmaster` | `amaai-lab/SonicMaster` | `93c7fa73c4dd446c9e656af34524b5f6a416afda` | studio |
| `universr` | `woongzip1/universr-audio` | `1c3294844285af851b6ffa56cbde4e43cd41fc2b` | vis |
| `yue2-3b` | `m-a-p/YuE2-3B` | `8f24312f187763b9854adeec87e437e2b03bbff1` | song |

**Historische Runde-4-Bestätigungsfrage (in Runde5 ausdrücklich beantwortet):** Diese22 Modelle/Manifest-Einträge in diesen7 geplanten nativen Images auf diesen8 Instanzen – bestätigen? Die Bestätigung gilt für diese konkrete Belegung einschließlich des offengelegten CPU-DSP-Eintrags, nicht als Beleg bereits verfügbarer Image-Digests oder geschlossener M2-Prüfung. Vor Provisionierung sind native Artefakte/Inhalte, Modellidentitäten, Angebote und Kosten zu prüfen. Nichts provisioniert.

**Getrennte Spur:** B3 braucht nach aktueller Betreiberanweisung Hetzner/SFU und Netzwerk-B1, keine Vast-GPUs; diese Modell-/Imagebestätigung ist keine B3-Startbedingung.

Konkreter vorgeschlagener Build-Quellstand dieser Bestätigung: `f551f689d55a0564052928be41b971f5d5a2f575` (Runde3, native Runtime-/Manifestdateien in Runde4 unverändert). Die sieben oben genannten Tag-Namen sind geplante Ausgabeartefakte dieses Quellstands, keine existierenden oder inhaltsgeprüften Digests. Repositories/Revisionen sind Git-Sollwerte; Verfügbarkeit der Remote-Gewichte und Inferenz werden damit nicht behauptet.

### Runde 5 – bestätigte Belegung, gemeinsame Buildquelle, vis-Grenze

Die Betreiberbestätigung gilt für die oben vollständig aufgeführten **8 Instanzen / 7 Images / 22 Manifest-Einträge**. Keine erneute Listenfreigabe nötig; Manifest, Modellpins und Flottenbelegung sind unverändert. Die frühere Frage und historischen Digests sind Herkunftsbelege, keine aktuellen Buildatteste.

Build und Dependency-/Packaging-Verträge lesen jetzt `services/audiomonastry-ai-runtime/Dockerfile.vast` (`deploy/vast/build-contract.json`). Sechs Images verwenden die native Runtime-Stufe mit expliziten Rollen-Abhängigkeiten; das siebte Image song bleibt in einer eigenen YuE2-Stufe mit getrennten Torch-/Transformer-Abhängigkeiten. Voice/Music teilen weiterhin exakt ein Image. Die früheren Basisrezepte sind Historie; Tests gegen eine andere Datei beweisen nicht mehr diesen Build.

`vast_image_attestation.py` bindet die sieben tatsächlich von Docker/Registry ausgegebenen Digests an die kompletten versionierten Runtime-Quellen, Buildauswahl, Workflow und Attestierungslogik. CI prüft die realen Image-Inhalte/Importe, erzeugt danach die acht Rollenreferenzen inklusive Voice/Music-Alias und Auditbelege. Vor jedem bezahlten Vast-Aufruf verlangt der Starter eine exakt passende `image-attestation.json`; fehlender/staler Fingerprint, abweichende Digests oder Aliasdrift sperren die Allokation. Ein vorhandenes altes images.json allein reicht nicht. Es wurde keine Allokation ausgeführt.

Lokal: Docker verfügbar, vfs-Treiber, rund5.2GB frei. Die frisch gelesene öffentliche PyTorch-Basis hat bereits3,748,077,342 komprimierte Layerbytes; die historischen sieben Images zusammen45,682,711,213 Bytes. Diese historischen Größen sind kein neuer Buildnachweis. Sieben vollständige CUDA-Images wurden deshalb nicht auf die kleine lokale Platte gezogen; Docker `--check` validierte die tatsächliche Runtime-Stufe ohne Warnungen. Der beauftragte reale Sieben-Image-Build läuft stattdessen über GitHub Actions (Belege und finales Ergebnis im Runde5-Bericht).

#### vis teilt die Instanz mit Audio-Post

Unverändert auf vis: `universr` und `mel-roformer-dereverb`. Konfiguration:48GB VRAM-Budget,6GB Sicherheitsreserve, geschätzte8GB Audio-Modelllast, maxConcurrentInference=1. Rein rechnerisch verbleiben34GB nach diesen Sollwerten; **das ist keine Messung** von Spitzenlast, CUDA-Workspace, Fragmentierung, Frames, Decoder oder Echtzeitlatenz. Hier gibt es weder /dev/nvidia* noch nvidia-smi. Gemeinsame GPU-/VRAM-Last und Eignung einer konkreten Vast-Karte sind daher **unbekannt**, keine Freigabe „passt“.

| Komponente | Stand / Konsequenz unter unveränderter22er-Liste |
|---|---|
| Audio-reaktive GLSL | Vorhandene Feature-/Shaderpfade (`src/core/visual/audioReactive.ts`, `webglRenderer.ts`, `featureBus.ts`) verwenden Medien und Live-Audio ohne neue Modellgewichte. Vorschlag: diesen Pfad als getrennten Rendererprozess auf der vis-Instanz binden, Audio-Post priorisieren und Frames/Resolution begrenzen. Ein dauerhafter Producer auf dieser Instanz und dessen GPU-Last sind noch nicht attestiert. |
| StreamDiffusion mit SD-Turbo/LCM | Die dafür benötigten Neuralgewichte sind **nicht** unter den bestätigten22 Einträgen. Deshalb nicht installiert/heimlich ergänzt. Der komplette vorgeschlagene Hybrid ist unter dieser unveränderten Liste nicht freigegeben. Kein Text-zu-Bild-Pfad. |
| ComfyUI-API-Fallback | Nur bereits vorhandene/vorgerenderte Medien beziehungsweise Komposition ohne zusätzlichen Diffusionscheckpoint wären mit der festen Liste vereinbar. Kein produktives API-Binding/Modell-Rendering hier behauptet. |
| CPU-Fallback | Vorhandene Canvas-/FFmpeg-Pfade, reduzierte Auflösung/Bildrate; benötigen keine neuen Modellslots. CPU-/Latenzgrenzen müssen auf dem Zielhost gemessen werden. |

Empfehlung innerhalb der bestätigten8/7/22: zunächst modellfreier GLSL-/Medienrenderer plus CPU-Fallback. Vor Scharfschaltung beide Audio-Post-Modelle und Renderer gemeinsam auf der konkreten GPU messen: Peak allocated/reserved VRAM, Render-Frametime und Audio-Inferenzlatenz, auch bei gleichzeitigem Laden;6GB Reserve und Audiopriorität beibehalten. Falls das nicht passt: reduzierte Renderauflösung/Framerate oder CPU. Eigener GPU-Slot bzw. kleinere/zusätzliche Neuralmodelle erfordern eine neue Betreiberentscheidung, da sie8/7/22 verändern würden. Kein FLUX/Wan und kein Trainingsstarter.

#### Runde5 – tatsächlicher Buildabschluss

[Build43487555348](https://github.com/kAInplanmusic/audioMONASTRY/actions/runs/43487555348) auf2509042: **sieben Imagejobs erfolgreich**, CPU-Import-/Modellidentitäts-/Renderer-Vertragstests im tatsächlichen Container bestanden. Brain und audio-brain prüfen jetzt die **wirklich gepinnten** `qwen3_5`-Konfigurationen; kein alter Qwen3-14B-Stellvertreter. Jeder Imagejob attestiert seinen eigenen Quellfingerprint; Aggregation sperrt nachträgliche Quelldrift. Sieben Digests plus Voice/Music-Alias sind im Artefaktcommit3760804 festgehalten und lokal erneut gegen Source-SHA256 `41517517421edc053cce061fe8aa174f245b1d580edbbc1d447c8960d2077401` geprüft. Vollständige Referenzen: `deploy/vast/images.json`, `deploy/vast/image-attestation.json`; Belege `R5-IMAGE-<role>-2509042c9d52`.

Das schließt den Build-/Digestteil von M2. Keine GPU wurde bestellt/gestartet. Der reale native Hostprobeaufruf meldet keine sichtbare GPU (`R5-VIS-GPU-UNAVAILABLE`). Gemeinsame UniversR-/DeReverb-/Renderer-Spitzenlast, Zieltreiber-/CUDA-Verträglichkeit, native Inferenz und ein laufender Visual-Producer bleiben unbestätigt. Die bestätigte22er-Liste bleibt unverändert; zusätzliche Style-Transfer-Gewichte wurden nicht eingebaut.

### Start, Snapshot-Stopp und Warmstart (2026-11-17)

`python scripts/gpu-pods.py <befehl> --yes` (Secrets nur serverseitig: `VAST_API_KEY` ausschließlich beim
Lifecycle-Worker (edge-1), Teardown und Portal, nie auf dem App-Server (Betreiber 2026-12-16); `AI_POD_TOKEN` (die App bekommt ihn vom Worker signiert mit den Pod-Adressen, nur im Speicher), `GHCR_USERNAME`/`GHCR_PASSWORD`, R2-Zugang, `HF_TOKEN`):

| Befehl | Wirkung | Kosten danach |
|---|---|---|
| `up` | Neuanmietung aller acht Rollen, Image-Pull + Gewichte aus R2 (Betriebs-Gate, siehe unten) | GPU + Disk |
| `stop` | Snapshot-Stopp: alle acht Instanzen gestoppt, Disks (Image + geprüfte Gewichte) bleiben | nur Disk |
| `resume` | Warmstart aus dem Snapshot: kein Image-Pull, Gewichte aus dem Cache; gleiche Digest-, Attestierungs-, Token- und Manifestprüfung wie `up` | GPU + Disk |
| `down` | alles löschen | 0 EUR/h |
| `replace --role R` | eine ausgefallene Rolle ersetzen, die sieben anderen laufen weiter; alle Prüfungen vor dem Löschen der alten Instanz, wartet nicht auf den Kaltstart | GPU + Disk |
| `sync` | ein nicht wartender Prüflauf für noch nicht bereite Rollen (Port, Modellinventar, `/ready`); schreibt neue Adressen | unverändert |

**Startknopf (Betreiber 2026-12-31):** Die erste Miete und das Ausschalten löst der Mixer-Halter im Menü der App aus. Die App merkt sich nur den
Wunsch (`server/fleetPower.ts`), der Worker auf edge-1 führt ihn aus (`scripts/fleet_power.py`). Ein unterbrochener Start wird gelöscht, nie fortgeführt;
nach 45 min wird abgebrochen. Ohne Knopfdruck mietet niemand eine ganze Flotte.

**Zwei Regelsätze (`VAST_FLEET_GATE`):** `test` (Standard von `vast-pods.py`, QA-Workflows und Messläufe) ist hart: sind am
Kaltstart-Ziel zwei Rollen offen oder eine an der Höchstgrenze, wird alles gelöscht. `operation` (Standard von `gpu-pods.py up`)
gibt jeder Rolle ihre eigene Frist (Ziel + Karenz ab ihrer Miete, höchstens drei Versuche). Wer endgültig scheitert, wird allein
gelöscht und steht in `failedRoles`; die übrigen gehen in Betrieb, der Lifecycle-Worker mietet nach. Die Kostengrenze bricht in
beiden Regelsätzen den ganzen Start ab.

Schlägt `resume` fehl, wird wieder gestoppt statt gelöscht. Fehlt eine Snapshot-Instanz (z. B. durch den
Auto-Stop der App, der weiterhin löscht), gilt `down` + `up`. Mit `VAST_APP_ENV` (optional `VAST_CA_DIR`)
übernehmen `up`/`resume` (ohne `--role`) die geprüften Pod-URLs per `scripts/vast-promote-runtime.py` in die App-Umgebung;
danach Node neu starten. Einzelne Rollen (`replace`, `resume --role`) meldet der Lifecycle-Worker signiert an die laufende App (`server/podEndpoints.ts`), ohne Neustart. GPU-Auswahl: 5–6 Typen je Rolle (`gpuPriority` in `deploy/gpu/pod-fleet.json`).
Nicht auf echter Vast-Hardware geprüft.

#### Kosten Snapshot-Stopp vs. Neustart (Vast-Doku + Angebotsdaten 2026-11-12)

Laut Vast-Doku (Billing, Managing Instances): Speicher wird in jedem Zustand außer `offline` berechnet,
auch gestoppt; Datenverkehr wird pro Byte in jedem Zustand berechnet; „Loading“ (Image-Pull) wird nicht
berechnet; ein Neustart wartet in `SCHEDULING` auf die ursprüngliche GPU, notfalls unbegrenzt.
`resume` bricht deshalb nach 300 s ohne `running` ab und stoppt wieder.

Flotte: 1280 GB Disk gesamt, Kaltstart-Download 219 GB (Images + Gewichte, `transfer-inventory.json`).
`storage_cost` in $/GB/Monat aus 306 aufgezeichneten Angeboten: Median 0,20, Spanne 0,004–1,0.
Umrechnung wie im Budget (0,92 EUR/USD × 1,19):

| Speicherpreis | gestoppt EUR/h | EUR/Tag |
|---|---|---|
| Minimum 0,004 $/GB/Monat | 0,01 | 0,19 |
| Median 0,20 | 0,39 | 9,34 |
| hoch 0,50 | 0,97 | 23,36 |

Neustart per `up`: Download-Gebühr im Median ca. 0,69 EUR (höchstens ca. 10,56 EUR) plus GPU-Zeit,
während die Gewichte laden. Faustregel: `stop`/`resume` lohnt sich nur für Pausen von wenigen
Stunden; über Nacht oder länger ist `down` günstiger. Der Auto-Stop der App bleibt deshalb beim Löschen.

#### Schneller Kaltstart für brain und audio-brain (2026-11-17)

- Pod (`pod_start.py`): Dateien ab 1 GiB werden über 8 parallele Range-Verbindungen (64-MiB-Teile,
  `AI_WEIGHTS_RANGE_STREAMS`) geladen, danach SHA-256 über die ganze Datei; ohne HTTP 206 Rückfall auf
  einen Strom. Vorher: ein Strom je Datei (brain = eine 30,9-GB-Datei).
- Hostsuche: `minDownloadMbps` je Rolle (alle 1000 Mbit/s, studio 800) filtert auf `inet_down`; dazu mindestens 200 Mbit/s Upload.
- Blackwell-Karten bekommen nur Rollen mit Nachweis (`BLACKWELL_PROVEN_ROLES` in `scripts/vast-fleet-plan.py`: brain, song). Das Basis-Image der übrigen (torch 2.8, CUDA 12.6) hat dafür keine Kernel.
- Rechnung: brain 39,4 GB (Image 8,5 + Gewichte 30,9) braucht für 10 min im Mittel ca. 525 Mbit/s, audio-brain
  13,5 GB ca. 180 Mbit/s. Das ist Theorie, gemessen ist nichts.
- ACHTUNG: `pod_start.py` gehört zum Image-Quellstand. Die Attestierung ist dadurch veraltet; `up`/`resume`
  verweigern den Start, bis die Images neu gebaut und attestiert sind.

### GPU-Auswahl nach Zahlenformat, Grafik und Kodierer (2026-11-17)

Quellen: Modell-Manifest (`quantization`), vLLM-Dokumentation (FP8), NVIDIA Video Encode and Decode Support Matrix
(Abruf 2026-11-17), Preise aus `deploy/gpu/pod-fleet.json` (Umfrage vom 12.11., USD/h, ohne Gewähr).

**Zahlenformate im Einsatz:** nur `qwen38-27b-fp8` (brain, vLLM) ist FP8. Alles andere ist bf16/fp16/fp32 und läuft auf jeder
Ampere-Karte oder neuer. FP8 rechnet laut vLLM nativ (W8A8) ab Rechenfähigkeit 8.9 (Ada, Hopper, Blackwell); auf Ampere (A40,
A6000, 3090) läuft es nur als Gewichts-FP8 über Marlin (W8A16): läuft, aber ohne FP8-Beschleunigung. Deshalb steht brain nur
auf Ada- und Blackwell-Karten (RTX 6000 Ada, L40, L40S, RTX PRO 5000/6000 Blackwell).

| Karte | VRAM | Rechenfähigkeit | FP8 nativ | NVENC (Quelle NVIDIA) | USD/h (Repo) |
|---|---|---|---|---|---|
| RTX A6000 | 48 | 8.6 Ampere | nein (Marlin) | 1 Engine, 7. Gen, kein AV1 | 0,33 |
| A40 | 48 | 8.6 Ampere | nein (Marlin) | 1 Engine, 7. Gen, kein AV1 | 0,35 |
| L40 | 48 | 8.9 Ada | ja | 3 Engines, 8. Gen, AV1 | 0,69 |
| RTX 6000 Ada | 48 | 8.9 Ada | ja | 3 Engines, 8. Gen, AV1 | 0,74 |
| L40S | 48 | 8.9 Ada | ja | 3 Engines, 8. Gen, AV1 | 0,79 |
| RTX PRO 5000 Blackwell | 48 | 12.x | ja | 9. Gen (Familie) | 0,82 |
| A100 80GB | 80 | 8.0 Ampere | nein (Marlin) | **keine NVENC** | 1,19 |
| RTX PRO 6000 Blackwell | 96 | 12.x | ja | 4 Engines, 9. Gen, AV1 | 1,64-1,69 |
| RTX 4090 | 24 | 8.9 Ada | ja | 2 Engines, 8. Gen, AV1 | 0,34-0,59 |
| RTX 5090 | 32 | 12.x | ja | 3 Engines, 9. Gen, AV1 | 0,31-0,69 |

Rechenfähigkeiten: allgemein bekannt, in dieser Sitzung nicht einzeln geprüft (Ada 8.9 und "Blackwell 12.x" für RTX/Workstation
stehen in der vLLM-Doku). Grafik (WebGL) für vis geht nur auf Karten mit Grafikfähigkeit (RTX/Quadro-Klasse, L40, A40, 4090/5090);
A100/H100 scheiden aus (bekannt, nicht geprüft).

**vis:** ein H.264-Strom braucht nur 1 NVENC-Engine, deshalb genügen A40/A6000. Wunschkarte ist die RTX 4090 (beste
Shaderleistung je Euro), dann 5090. `universr`/`mel-roformer-dereverb` sind nach studio umgezogen (2026-11-17); vis hat keine Modelle mehr. Standardkarten bleiben
A40 und L40 (Betreiber); **erste Wahl ist die RTX 4090** (Betreiber 2026-11-17), danach A40, L40, 5090; der Planer nimmt das billigste passende Angebot. Wahrscheinlicher Engpass bei vis ist die CPU
(JPEG-Kodierung, Clip-Dekodierung), nicht die Shaderleistung: Hosts mit mindestens 8 Kernen wählen. Ungemessen.

**Budget (alle 8, Repo-Formel USD x 0,92 x 1,19 + 0,4 EUR Reserve + 0,39 EUR Disk-Median):**
- erste Wahlen: 5,99 USD/h = **7,35 EUR/h**
- Sparprofil (ears und music auf RTX A6000): 5,17 USD/h = **6,45 EUR/h**
- jede Rolle auf ihrer teuersten Ausweichkarte: 10,67 EUR/h; das verhindert der Planer, er bricht bei Plänen über 10 EUR/h ab.


#### MOSS-Audio: Stand 2026-11-17 (nur Befund, nichts geändert)
Im Repo laufen für ears `moss-music-8b-instruct` (OpenMOSS-Team/MOSS-Music-8B-Instruct, bf16, ca. 9,05 Mrd. Parameter, Architektur `moss_music`:
Musikverständnis, Liedtext-ASR, Musikbeschreibung, Akkorderkennung) und im Kandidatenkatalog `moss-music-8b-thinking`. Die neuere Familie **MOSS-Audio**
(Architektur `moss_audio`, Veröffentlichung 2026-04-13, Apache-2.0, Technikbericht arXiv 2606.01802) steht in keinem davon:
- **4B-Instruct, 4B-Thinking** (Qwen3-4B + MOSS-Audio-Encoder, ca. 4,6 Mrd.) und **8B-Instruct, 8B-Thinking** (Qwen3-8B, ca. 8,6-9,05 Mrd.), bf16.
- Allgemein: Sprache, Umgebungsgeräusche, Musik, Audiobeschreibung, zeitbezogene Fragen, Schlussfolgern, ASR mit Zeitstempeln (im Repo ist STT ausgeschlossen).
- Im Bericht liegt 8B-Thinking mit durchschnittlich 71,08 vorn (4B-Thinking 68,37; 8B-Instruct 66,32; 4B-Instruct 64,04). 8B-Thinking hat bei Hugging Face
  ca. 109.000 Abrufe gegen ca. 13.600 für MOSS-Music-8B-Instruct. Einen direkten Vergleich der beiden Familien auf Musikaufgaben habe ich nicht gefunden.
- VRAM-Folge: 8B belegt wie MOSS-Music-8B etwa 26 GB (Manifest-Schätzung); 4B etwa 10 GB. Beide laufen mit `trust_remote_code` (Custom-Code).
Andere neue OpenMOSS-Modelle (nicht relevant, weil generativ oder Video): MOSS-Image (Okt 2026), MOSS-VL-Realtime (Sep 2026), MOSS-Transcribe-preview-2B (nur ASR).
Offen: als Kandidat in `deploy/gpu/frontier-candidates.json` aufnehmen (gepinnte Revision, R2-Spiegel) und gegen MOSS-Music auf eigenen Tracks vergleichen.

### Manifest-gebundene Grenzen (2026-12-14)

Quelle ist `model_manifest.json`; Runtime und Server lesen dieselben Felder (`src/core/ai/orchestrator/manifestLimits.ts`).

- **brain:** `maxModelLen` 8192 (vLLM-Argument). Budget = 8192 minus angeforderte Ausgabe-Token (max. 2048), gezählt mit dem Modell-Tokenizer; ältester Verlauf (`history`) fällt zuerst, Systemprompt nie; sonst deutsche Fehlermeldung statt vLLM-Fehler.
- **sonicmaster:** `maxDuration` 240 s (= Handlergrenze), `timeout` 960 s (> interne Handlerfrist 900 s). Der Server lehnt WAV über 240 s vor dem Versand ab.
- **yue2-3b:** gemessen 25 Tokens je Sekunde (Lauf 52987694492: 3908 Tokens = 156,3 s); der Server rechnet damit plus 10 % für den Schluss. Die 50/s im Manifest ist überholt, das Manifest gehört aber zum gebauten Image. Songs höchstens 2:30 min, weil der Handler Ausgaben über 32 MB ablehnt.
- **songMONK (Betreiber 2026-12-31, ähnlich wie Suno):** zwei Felder, Beschreibung und „Text oder Anweisungen“. Fertiger Text wird wörtlich gesungen, sonst schreibt ihn die Rolle brain (`server/songLyrics.ts`). Ohne brauchbaren Text rechnet die Song-Karte nicht.
- **Gemiedene Vast-Rechner:** nicht rechtzeitig bereite Hosts 30 Tage; die Liste liegt über das Ende der Server hinaus in R2 (`fleet/host-memory.json`, `server/fleetHostMemory.ts`).
- **Server-Frist:** Vast-Jobs und Runtime-URL warten mindestens `timeout` des Modells (`VAST_AI_TASK_TIMEOUT_MS` ist nur Untergrenze).
- **Routbar** sind nur Manifest-IDs (Voice-/Song-Allowlist, Env-Defaults, `VOICE_AI_MODEL_ALLOWLIST`). Die Runtime lehnt Nicht-Manifest-IDs ab; die Tasks classify/transcribe/diarize/image.embed/agent.orchestrate sind aus der Handlertabelle entfernt.
- **Launch-Image:** `scripts/vast-fleet-module.py resolve_image` nimmt ohne Env-Override nur das digest-gepinnte Image aus `deploy/vast/images.json` (kein Rückfall auf `pod['image']`); fehlt es, bricht der Start ab.

---

## 5. Umgebungsvariablen und Secrets

*Quelle: `docs/ENV_MATRIX.md`.*

> Stand: 2026-09-13 · Erzeugt aus Code- und Template-Analyse (Phase 1/7).
> Regel: **Alias-Namen werden nur mit Warnung gelesen, nie still umbenannt.**
> Kanonisches Schema (Commit 359ce7e): `RP_*` (RunPod), `SB_*` (Supabase),
> `CFR2_*` (Cloudflare R2 nativ), `CFS3_*` (Cloudflare R2 S3-kompatibel).

### 1. Laufzeit-Kern (server.ts + src)

| Erwarteter ENV-Name | Tatsächlich verwendet | Quelle | Pflicht | Default | Validierung | Komponenten | Secret |
|---|---|---|---|---|---|---|---|
| `PORT` | `PORT` | Prozess | nein | `8080` | Nummer | server.ts, alle Services | nein |
| `NODE_ENV` | `NODE_ENV` | Prozess | nein | – | – | server.ts (Production-Warnungen) | nein |
| `STUDIO_ACCESS_TOKEN` | `STUDIO_ACCESS_TOKEN` | .env | **ja (prod)** | – | 32+ Zeichen empfohlen | server.ts (fail-closed Auth) | **ja** |
| `MAIN_OUT_USER_ID` | `MAIN_OUT_USER_ID` | .env | nein | erster Admin | non-empty String | server.ts P0-1 (MixerMONK-Pin) | nein |
| `SESSION_HOST_USER` | `SESSION_HOST_USER` | .env | empfohlen | erster Join | non-empty String | server.ts `roleForSessionUser` | nein |
| `SESSION_ROLE` | `SESSION_ROLE` | .env | nein | `guest` | admin/producer/engineer/guest | server.ts `roleForSessionUser` | nein |
| `REDIS_URL` | `REDIS_URL` | .env | nein | – | URL | server.ts (Socket-Adapter + Session-Persistenz) | **ja** |
| `APP_INSTANCES` | `APP_INSTANCES` | .env | bei mehr als einer App-Instanz | `1` | Nummer | server/lockStore.ts (> 1 ohne erreichbaren Redis: Start bricht ab) | nein |
| `SIGNALING_ALLOWED_ORIGINS` | `SIGNALING_ALLOWED_ORIGINS` | .env | nein | alle | CSV-URLs | server.ts (Origin-Check) | nein |
| `SIGNALING_IDLE_TIMEOUT_MS` | `SIGNALING_IDLE_TIMEOUT_MS` | .env | nein | 300000 | Nummer | server.ts | nein |
| `SIGNALING_SOCKET_SWEEP_MS` | `SIGNALING_SOCKET_SWEEP_MS` | .env | nein | 30000 | Nummer (min. 1000) | server/realtime.ts + server/socketLiveness.ts (F8: Sweep toter/idle Sockets) | nein |
| `AUDIOMONASTRY_TEST_RESET` | `AUDIOMONASTRY_TEST_RESET` | .env (nur Dev/Test) | nein | – | `1` = an; nur wirksam mit `NODE_ENV != production` | server.ts + server/routes/sessionRoutes.ts (F8: `/api/session/reset`, `/api/session/state`) | nein |
| `AUDIOMONASTRY_SERVE_DIST` | `AUDIOMONASTRY_SERVE_DIST` | nur Dev/Test (setzt `playwright.config.ts` bei `E2E_BUILT=1`) | nein | – | `1` = gebaute App statt Entwicklungsfassung ausliefern; in Produktion ohne Wirkung | server.ts | nein |
| `IDLE_SHUTDOWN_MINUTES` | `IDLE_SHUTDOWN_MINUTES` | .env | nein | `30` | Nummer (Bruchteile nur für Trockenläufe) | server/idleSignal.ts + server/routes/opsRoutes.ts (F9: Fallback-Schwelle, wenn der Timer kein `thresholdSec` schickt) | nein |
| `SIGNALING_MAX_CLIENTS` | `SIGNALING_MAX_CLIENTS` | .env | nein | – | Nummer | server.ts | nein |
| `UPLOAD_MAX_MB` | `UPLOAD_MAX_MB` | .env | nein | 250 | Nummer | server.ts `/api/upload` | nein |
| `STEM_MAX_UPLOAD_MB` | `STEM_MAX_UPLOAD_MB` | .env | nein | 100 | Nummer | server.ts `/api/separate-stems` | nein |
| `STEM_MAX_JOBS` | `STEM_MAX_JOBS` | .env | nein | 2 | Nummer | server.ts (Backpressure) | nein |
| `STEM_JOB_TIMEOUT_MS` | `STEM_JOB_TIMEOUT_MS` | .env | nein | 300000 | Nummer | server.ts | nein |
| `TURN_STATIC_AUTH_SECRET` | `TURN_STATIC_AUTH_SECRET` | .env | nein | – | non-empty | server/webrtcConfig.ts | **ja** |
| `TURN_URLS` | `TURN_URLS` | .env | nein | – | URL | server/webrtcConfig.ts | nein |
| `VISION_ARTIFACT_DIR` | `VISION_ARTIFACT_DIR` | .env | nein | system temp | Pfad | server/visionArtifacts.ts | nein |
| `VITE_ENABLE_LOCAL_EMBEDDINGS` | `VITE_ENABLE_LOCAL_EMBEDDINGS` | Vite | nein | – | boolean | src/utils/LocalEmbeddingProvider.ts | nein |
| `SCRAPE_TOKEN` | `SCRAPE_TOKEN` | .env | nein | – | 16+ Zeichen empfohlen | server.ts (Lese-Metriken: `/api/metrics`, `/api/online`, `/api/idle-signal`), Prometheus, Hetzner-Idle-Timer | **ja** |
| `UPLOAD_CHUNK_DIR` | `UPLOAD_CHUNK_DIR` | .env | nein | `<tmp>/audiomonastry-uploads` | Pfad | server/chunkedUpload.ts (Teil-Uploads) | nein |
| `UPLOAD_CHUNK_RATE_LIMIT_MAX` | dito | .env | nein | `240` | Nummer/min | server.ts (eigener Limiter fuer Chunk-Uploads) | nein |
| `ALERT_WEBHOOK_TOKEN` | `ALERT_WEBHOOK_TOKEN` | .env | nein | – | **16+ Zeichen erzwungen** (`length >= 16`, sonst inaktiv) | server.ts (Maschinen-Endpunkt `/api/alerts/webhook`) | **ja** |
| `CRITICAL_WEBHOOK` | `CRITICAL_WEBHOOK` | .env/Compose | nein | App-Route | URL | docker-compose.monitoring.yml (Alertmanager-Direktroute fuer `severity="critical"`) | **ja** |
| `DISCORD_WEBHOOK` / `SLACK_WEBHOOK` | dito | .env | nein | – | URL | server.ts `/api/alerts/webhook` (Weiterleitung) | **ja** |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | dito | .env | nein | – | Token/ID | server.ts `/api/alerts/webhook` | **ja** |
| `BACKEND_MAIN_BLOCK_MS` | `BACKEND_MAIN_BLOCK_MS` | .env | nein | `10` | genau 10/20/50/100, sonst Startfehler | server/backendMainBlock.ts (Blockraster Backend-Main, TODO 3.3) | nein |

### 1b. Idle-Auto-Shutdown-Timer (PROD-P3-F9 / F9)

Der Timer läuft auf dem Knoten und **entscheidet nichts selbst**: er holt
`GET /api/idle-signal` auf dem App-Port ab und schreibt die Antwort samt
HTTP-Status ins Log. Die Regeln stehen rein und getestet in
`server/idleSignal.ts` (idle nur, wenn keine Socket-Clients, keine offenen
Sockets/SSH/Load/Container-Jobs und kein erfolgreicher App-Request innerhalb der
Schwelle; Shutdown nur bei `idle` UND erreichter Schwelle). Ohne lesbares Signal
ist der Lauf fail-safe.

| Name | Ort | Default | Bedeutung | Secret |
|---|---|---|---|---|
| `IDLE_SHUTDOWN_MINUTES` | Knoten-`.env` (App) | `30` | Fallback-Schwelle der App, wenn der Timer kein `thresholdSec` schickt | nein |
| `SCRAPE_TOKEN` | Knoten-`.env` + `/etc/audiomonastry/idle-check.env` | – | Maschinen-Token des Timers (`x-scrape-token`; Fallback `STUDIO_ACCESS_TOKEN`) | **ja** |
| `IDLE_MINUTES` | Installer/Unit-Environment | `30` | Schwelle des Timers in Minuten → `thresholdSec` | nein |
| `CHECK_INTERVAL` | Installer | `5` | Prüfintervall des Timers in Minuten (`OnUnitActiveSec`) | nein |
| `IDLE_CHECK_URL` | `/etc/audiomonastry/idle-check.env` | `http://127.0.0.1:8080/api/idle-signal` | Ziel des Checks; Port 80 ist Caddy (308!) | nein |
| `IDLE_CHECK_ENV_FILE` | Prozess/Unit | `/etc/audiomonastry/idle-check.env` | Ort der Zugangsdatei (Modus 0600) | nein |
| `LOG` | Installer/Unit-Environment | `/var/log/audiomonastry-idle-shutdown.log` | Logdatei des Checks | nein |
| `IDLE_ALLOW_TOKEN_LESS` | Installer | `0` | `1` = Timer auch ohne Token installieren (blind, fährt nie herunter) | nein |
| `IDLE_BIN_DIR`, `IDLE_UNIT_DIR` | Installer (nur Tests) | `/usr/local/bin`, `/etc/systemd/system` | Zielverzeichnisse der Kopien — damit Tests ohne root/systemd laufen | nein |

`IDLE_SHUTDOWN_MINUTES` und `SCRAPE_TOKEN` stehen seit 2026-09-21 auch in
`.env.hetzner.example` (sie waren nur hier dokumentiert — genau das war die offene
SSOT-Lücke zu PROD-P3-F9). Reihenfolge beim Token: der Timer bevorzugt die Datei
`idle-check.env`; legt der Installer sie an, übernimmt er einen vorhandenen
`SCRAPE_TOKEN`/`STUDIO_ACCESS_TOKEN` aus der App-`.env` und gibt den Wert nie aus.
Ohne Token bricht der Installer mit Exit 2 und Klartext ab, **bevor** er Units
aktiviert (ein Timer ohne Token kann strukturell nie auslösen = dieselbe
Fehlerklasse wie der F9-Befund).

### 1c. GPU-Wächter im Portal (`services/portal-worker/src/gpuGuard.js`)

Der Portal-Worker ist seit 2026-12-28 nur noch dieser Cron-Wächter (Betreiberentscheid: Login, Start, Ladeseite und
Weiterleitung gelöscht, kein Weg von außen). Er läuft alle 5 Minuten, unabhängig von den Hetzner-Servern. Löscht alle Vast-Instanzen mit dem Präfix
`audiomonastry-vast-`, wenn die Flotte abgebaut wird, die App 45 Minuten nicht erreichbar ist oder nach Leerlauf (30 min)
plus Karenz (45 min) noch GPUs laufen. Nie bei aktiver App. Die Zeiten sind Konstanten im Code. Lehnt die App beide Tokens
ab, wird nicht gelöscht (sie lebt), das Ergebnis nennt den Fehler. GPU-Tests ohne App länger als 45 Minuten brauchen eine Pause.

| Name | Bedeutung | Secret |
|---|---|---|
| `HCLOUD_TOKEN` | Portal-Secret; ohne ihn bleiben die Server stehen, die GPUs werden trotzdem überwacht | **ja** |
| `VAST_API_KEY` | Portal-Secret; fehlt er, meldet jeder Lauf `FEHLER` | **ja** |
| `SCRAPE_TOKEN`, `STUDIO_ACCESS_TOKEN` | Portal-Secrets, gleiche Werte wie in der App; eines von beiden muss passen | **ja** |
| `GPU_GUARD` | KV-Bindung: `state` = Zeiten und letztes Ergebnis, `pause` = ISO-Zeitpunkt, höchstens 6 h voraus | nein |

### 2. Supabase (kanonisch `SB_*`)

| Erwartet | Verwendet | Alias (Warnung) | Pflicht | Komponenten | Secret |
|---|---|---|---|---|---|
| `SB_URL` | `SB_URL` | `SUPABASE_URL` | nein (offline-fähig) | src/config/supabaseKeys.ts, server.ts | nein |
| `SB_SERVICE_ROLE` | `SB_SERVICE_ROLE` | `SUPABASE_SERVICE_ROLE` | nein | server.ts (Server-Schreibzugriff) | **ja** |
| `SB_ANON_PUB` | `SB_ANON_PUB` | `SUPABASE_ANON_PUB` | nein | src/config/supabaseKeys.ts (Server) | nein (publishable) |
| `SB_PUBLISHABLE` | `SB_PUBLISHABLE` | – | nein | src/config/supabaseKeys.ts (Server) | nein (publishable) |
| `SB_SECRET` | `SB_SECRET` | `SUPABASE_SECRET` | nein | server.ts | **ja** |
| `SB_PAT` | `SB_PAT` | `SUPABASE_PAT` | nein | scripts (Migrationen) | **ja** |

Seit 2026-12-29 (Betreiber) stehen keine Supabase-Werte mehr im Browser-Bundle: der Browser fragt nur den eigenen Server
(`/api/library`, `/api/cloud/*`). `vite.config.ts` lässt nur die dort gelisteten `VITE_*`-Präfixe durch; der Launch-Preflight
(Schritt 5) baut mit gesetzten Werten und schlägt fehl, wenn sie im Bundle auftauchen.

### 3. Cloudflare R2 (kanonisch `CFR2_*`/`CFS3_*`)

| Erwartet | Verwendet | Alias (Warnung) | Komponenten | Secret |
|---|---|---|---|---|
| `CFR2_ACCOUNT_ID` | `CFR2_ACCOUNT_ID` | `CLOUDFLARE_ACCOUNT_ID`, `CF_ACCOUNT_ID` | server/cloud.ts | nein |
| `CFR2_ACCESS_KEY_ID` | `CFR2_ACCESS_KEY_ID` | `CLOUDFLARE_ACCESS_KEY_ID` | R2-Schreibpfad | **ja** |
| `CFR2_SECRET_ACCESS_KEY` | `CFR2_SECRET_ACCESS_KEY` | `CLOUDFLARE_SECRET_ACCESS_KEY` | R2-Schreibpfad | **ja** |
| `CFR2_BUCKET` | `CFR2_BUCKET` | – | server/cloud.ts | nein |
| `CFR2_PUBLIC_URL` | `CFR2_PUBLIC_URL` | – | Public-Read-URLs | nein |
| `CFS3_ACCESS_KEY` | `CFS3_ACCESS_KEY` | `CFS3_ACCESS_KEY_ID` | S3-kompatibler Pfad | **ja** |
| `CFS3_SECRET_KEY` | `CFS3_SECRET_KEY` | `CFS3_SECRET_ACCESS_KEY` | S3-kompatibler Pfad | **ja** |
| `CFS3_ENDPOINT` | `CFS3_ENDPOINT` | – | S3-kompatibler Pfad | nein |
| `CFS3_BUCKET` | `CFS3_BUCKET` | – | S3-kompatibler Pfad | nein |
| `CFS3_PUBLIC_URL` | `CFS3_PUBLIC_URL` | `CFR2_PUBLIC_URL` | Public-Read-URLs | nein |
| `CFS3_PUBLIC_KEY` | `CFS3_PUBLIC_KEY` | – | S3-kompatibler Pfad | nein |

**FIX F2 (2026-09-20) – eine Herkunft, Abweichungen laut:** `server/r2Config.ts`
ist die EINZIGE Auflösung. Gelesen werden die oben genannten Aliasse; auf app-1 lagen die
Werte unter `CFS3_ACCESS_KEY_ID`/`CFS3_SECRET_ACCESS_KEY`, die der Server vorher
**still ignorierte** (Folge: `SignatureDoesNotMatch`). Liefern zwei gesetzte
Variablen unterschiedliche Werte für dasselbe Feld, ist das eine gemeldete
Abweichung (`/api/cloud/health` → `r2.credentials.deviation`, Warnung im Log,
`docs/OPS_RUNBOOK.md` Abschnitt 12) – kein stilles Priorisieren. Werte erscheinen
dabei nie im Klartext, nur als Fingerabdruck.

### 4. RunPod-GPU-Flotte (kanonisch `RP_*`)

| Erwartet | Verwendet | Alias (Warnung) | Komponenten | Secret |
|---|---|---|---|---|
| `RP_API_KEY` | `RP_API_KEY` | `RUNPOD_API_KEY` | runpodProvider.ts, fleetWake.ts | **ja** |
| `RP_AGENT_KEY` | `RP_AGENT_KEY` | – | runpodProvider.ts (Vorrang) | **ja** |
| `RP_ENDPOINT_ID_BRAIN/EARS/VOICE/MUSIC/IMAGE/VIDEO_REAL/VIDEO_ABSTRACT/ORCHESTRATOR` | `RP_ENDPOINT_ID_*` | `RUNPOD_ENDPOINT_ID_*` | endpointRegistry.ts (8-Instanzen-Flotte) | nein |
| `RP_ENDPOINT_ID` | `RP_ENDPOINT_ID` | `RUNPOD_ENDPOINT_ID` | endpointRegistry.ts (Legacy-Fallback, gilt für ALLE 8 Rollen) | nein |
| `RP_BRAIN_OPENAI_URL` | `RP_BRAIN_OPENAI_URL` | – | LlmRouter (vLLM-Override) | nein |
| `RUNPOD_BRAIN_OPENAI_URL` | `RUNPOD_BRAIN_OPENAI_URL` | – | LlmRouter (Server-Pfad liest genau diesen Namen) | nein |
| `RUNPOD_API_BASE` | `RUNPOD_API_BASE` | – | runpodProvider.ts (Tests) | nein |
| `RP_S3_ACCESS_KEY` / `RP_S3_SECRET_KEY` | `RP_S3_*` | – | RunPod-Payload-Transfer | **ja** |

### 4b. Brain-OpenAI-Pfad (vLLM)

Live gemessen 2026-09-16 gegen den Brain-Endpoint (`Qwen/Qwen3-14B-AWQ`):

```
POST https://api.runpod.ai/v2/<brain-endpoint-id>/openai/v1/chat/completions
Authorization: Bearer <RP_AGENT_KEY|RP_API_KEY|RUNPOD_API_KEY>
{ "model": "Qwen/Qwen3-14B-AWQ", "messages": [...], "max_tokens": 32,
  "chat_template_kwargs": { "enable_thinking": false } }
```

* Ohne `enable_thinking: false` verbraucht der Qwen3-`<think>`-Block das
  Token-Budget komplett (gemessen: 16/16 Tokens, `finish_reason=length`, keine
  nutzbare Antwort). Mit der Payload des App-Pfads: `Paris`,
  `finish_reason=stop`, 2 Tokens. Die Abschaltung ist tragend, nicht kosmetisch -
  `LlmRouter` schickt sie deshalb standardmaessig mit.
* Kaltstart im Messlauf: 4m48s bzw. 2m35s (Worker-Skalierung von 0).
* Der Brain braucht **kein** `HF_TOKEN`; `Qwen/Qwen3-14B-AWQ` ist auf Hugging
  Face nicht gated (live ohne Token verifiziert).

### 5. AI-Orchestrator / LLM

| Erwartet | Verwendet | Default | Komponenten | Secret |
|---|---|---|---|---|
| `DEEPSEEK_API_KEY` | `DEEPSEEK_API_KEY` | – | src/core/ai/clientLlm.ts, LlmRouter | **ja** |
| `AI_JOB_TIMEOUT_MS` | `AI_JOB_TIMEOUT_MS` | 120000, je Modell mindestens die Frist aus `model_manifest.json` | aiOrchestrator.ts | nein |
| `AI_SESSION_IDLE_TIMEOUT` | `AI_SESSION_IDLE_TIMEOUT` | – | SessionManager (Scale-to-Zero) | nein |
| `AI_LOG_LEVEL` | `AI_LOG_LEVEL` | INFO | aiLogger.ts | nein |
| `AI_COST_*` | `AI_COST_*_USD_PER_HOUR` u. a. | rollenabhängig | costTracker.ts | nein |
| `AI_CB_FAILURE_THRESHOLD` / `AI_CB_RESET_MS` | `AI_CB_*` | 5 / 30000 | circuitBreaker.ts | nein |
| `AI_MAX_VRAM` | `AI_MAX_VRAM` | 80 | modelManager.ts | nein |
| `AI_START_MODE` | `AI_START_MODE` | – (Verhalten aus `AI_MODE`) | aiStartMode.ts: `simulation` (CPU-Fallback, nie Vast, Status `degraded`) oder `on` (nur mit frischem Guthabenbericht des Lifecycle-Workers ≥ Mindestguthaben, `POST /api/ai/fleet/worker-report`, fail-closed; die App hält keinen `VAST_API_KEY`) | nein |
| `AI_MIN_VAST_CREDIT_USD` | `AI_MIN_VAST_CREDIT_USD` | 10 | aiStartMode.ts (Mindestguthaben für „AI on“) | nein |

### 6. Python-AI-Runtime (services/audiomonastry-ai-runtime)

| Name | Pflicht | Default | Secret |
|---|---|---|---|
| `AI_ROLE` | nein (Legacy-All) | – | nein |
| `AI_DEVICE` / `AI_RUNTIME_DEVICE` | nein | simulated | nein |
| `AI_MODEL_MANIFEST` | nein | model_manifest.json | nein |
| `HF_TOKEN` | nein | – | **ja** |
| `HF_HOME` | nein | /data/hf-cache | nein |
| `AI_MCP_PERMISSION` | nein | READ | nein |
| `AI_MCP_API_TOKEN` | nein | – | **ja** |
| `AI_UPLOAD_ROOT` / `AI_MAX_UPLOAD_MB` | nein | temp / 50 | nein |
| `AI_SEPARATION_TIMEOUT_SEC` | nein | 900 | nein |
| `AI_TASK_TIME_LIMIT_SEC` / `AI_TASK_SOFT_TIME_LIMIT_SEC` | nein | – | nein |
| `AI_RESULT_EXPIRES_SEC` | nein | – | nein |

### 7. Migrationsstrategie für Alias-Namen

1. Alias bleibt lesbar, wird aber beim Lesen mit `console.warn`/`aiLogger.warn` protokolliert.
2. `.env.TEMPLATE`/`.env.example`/`.env.hetzner.example` dokumentieren nur kanonische Namen.
3. Umstellung je Betreiber: alten Namen durch kanonischen ersetzen, App neu starten,
   Warnung verschwindet. Kein Code entfernt Alias-Namen unangekündigt.

### 8. Bekannte Altlasten (nicht still umbenannt)

**Stand 2026-09-17 (SEC-P1-002, gemessen statt vermutet):** Die lokale `.env`
wurde von den ungenutzten Cloudflare-/Comet-Tokens befreit. Entfernt:
`CFR2_API_KEY`, `CF_ACCESS_TOKEN`, `CF_API_TOKEN`, `CFR2_API_TOKEN`,
`COMET_API_KEY` (Backup der Datei: `.env.bak-<ts>-sec-p1-002`). `CF_API_KEY` und
`CF_ACCOUNT_TOKEN` waren bereits vorher aus der `.env` verschwunden.

Referenzprüfung (kein Code liest diese Namen - geprüft in `src/`, `server/`,
`services/`, `scripts/`, `.github/`, `docker-compose*`, `Dockerfile*`,
`Caddyfile`): einzig `CFR2_API_TOKEN` hatte einen Konsumenten,
`scripts/wake-on-login/deploy.sh` (Fallback `CF_TOKEN`) - dieser Token war bei
der Messung bereits **tot** (HTTP 401), das Skript war also schon vorher nicht
lauffähig und braucht für einen Wake-on-Login-Deploy einen frischen Token per
`CF_TOKEN`.

Gültigkeitsmessung 2026-09-17 gegen `GET https://api.cloudflare.com/client/v4/user/tokens/verify`:

| Token | Ergebnis | Konsequenz |
|---|---|---|
| `CF_API_TOKEN` | HTTP 200, `status: active` → **gültig** | **Stand 2026-09-23 (abends): wieder gesetzt, auf Entscheidung des Betreibers.** Vorgeschichte: `SEC-P1-005` stellte fest, dass der Wert entgegen zwei DONE-Aussagen noch auf der Platte lag; er wurde entfernt (0 Dateien, 0 Commits in der Historie — das Repo hat ihn nie geleakt). Am selben Abend hat der Betreiber **neue** Cloudflare-Zugangsdaten geliefert. Der eingetragene Wert wurde **vor dem Eintragen gemessen**: `GET /user/tokens/verify` → **HTTP 200, `status: active`**. Details und die Zuordnung der drei Token siehe `docs/SEC_CF_TOKEN_ROTATION.md`. |
| `CF_TOKEN_UT` (`cfut_…`) | `GET /user/tokens/verify` → **200, active**; `/accounts` → 200 | **Das gültige API-Token.** Steht zusätzlich als `CF_API_TOKEN` (kanonischer Name). |
| `CF_TOKEN_ACCOUNT` (`cfat_…`) | `/user/tokens/verify` → 401 (erwartbar, kontogebunden); `/accounts` → **200** | Kontogebundenes Token: antwortet auf Konto-Ebene. Für kontoweite Aufrufe brauchbar, **nicht** für `/user/*`. |
| `CF_TOKEN_KEY` (`cfk_…`) | `/user/tokens/verify` → **401** (Code 1000); `/accounts` → **403** | **Mit `Authorization: Bearer` nicht verwendbar — Zweck offen.** Siehe `SEC-P2-005` in `MASTERTODOENDE.json`. |
| `CFS3_ENDPOINT` / `CFS3_ACCESS_KEY` / `CFS3_SECRET_KEY` / `CFR2_ACCOUNT_ID` | **live geprüft 2026-09-23:** `HeadBucket` OK, `ListObjectsV2` liefert echte Objekte | R2-Zugang funktioniert. Kreuzprobe: die `CFR2_ACCOUNT_ID` ist identisch mit der Subdomain im `CFS3_ENDPOINT` — die beiden Angaben bestätigen sich gegenseitig. |
| `CFR2_API_TOKEN` | HTTP 401 (Code 1000) → tot | entfernt |
| `CF_ACCESS_TOKEN` | HTTP 401 (Code 1000) → tot | entfernt |
| `CFR2_API_KEY`, `COMET_API_KEY` | nicht prüfbar / kein Repo-Konsument | entfernt (`COMET_API_KEY` gehört zur externen Deep-Code-Integration, nicht zum Repo) |

Weiter ungenutzt in der `.env`, aber **bewusst nicht angefasst** (kein
Repo-Konsument auffindbar, externe Werkzeuge des Betreibers sind nicht
ausschließbar - Betreiberentscheidung, siehe SEC-P1-002): `CFS3_PUBLIC_KEY`
(öffentlicher Schlüssel, kein Secret), `DNS_HC_TOKEN`, `GHCR_REPO`,
`GHCR_TOKEN` (`GHCR_USERNAME`/`GHCR_PASSWORD` werden von Deploy-Skripten
gelesen), `RP_S3_ACCESS_KEY`, `RP_S3_SECRET_KEY`, `SB_PROJECT_ID`,
`SB_REST_ENDPOINT`, `SQ_PERSONAL_TOKEN`. Diese gehören in einen eigenen
Aufräum-/Rotationslauf oder in die Löschung beim Anbieter; das bloße Entfernen
aus der `.env` widerruft sie nicht.

### 8b. Alarmzustellung (PROD-P1-004, 2026-09-18 gemessen)

Ohne `ALERT_WEBHOOK_TOKEN` antwortet `POST /api/alerts/webhook` mit
`401 STUDIO_TOKEN_REQUIRED` – genau das passierte live: der Alertmanager konnte
kein Studio-Cookie halten, jede Zustellung scheiterte. Reihenfolge deshalb:
Token setzen → Alertmanager rendert ihn beim Start in den
`http_config.authorization`-Header (Platzhalter `__ALERT_WEBHOOK_TOKEN__`) →
erst danach Alarme erwarten. `CRITICAL_WEBHOOK` ist der zweite, unabhaengige Weg
fuer Alarme, die die App selbst betreffen (App-Down) – ohne ihn zeigt
`http_config` weiter auf die App-Route.

### 3b. Hetzner Object Storage als Backup-Ziel (PROD-P0-002, 2026-09-14)

Kanonisch: `HOS_S3_*` (Hetzner Object Storage, S3-kompatibel). Der Uploader
`scripts/r2-backup.mjs` liest in dieser Reihenfolge: `BACKUP_S3_*` → `HOS_S3_*`
→ `CFS3_*`/`CFR2_*`. Damit ist das Backup-Ziel unabhaengig vom R2-Sample-Upload.

| Erwarteter ENV-Name | Verwendet von | Pflicht | Beispiel | Secret |
|---|---|---|---|---|
| `HOS_S3_ACCESS_KEY` | scripts/r2-backup.mjs, scripts/backup.sh --offsite | fuer Off-Site | 20 Zeichen (Hetzner-Format) | **ja** |
| `HOS_S3_SECRET_KEY` | dito | fuer Off-Site | 40 Zeichen (Hetzner-Format) | **ja** |
| `HOS_S3_ENDPOINT` | dito | fuer Off-Site | `https://nbg1.your-objectstorage.com` | nein |
| `HOS_S3_BUCKET` | dito | fuer Off-Site | `audiomonastry-backups` | nein |
| `HOS_S3_REGION` | dito (optional) | nein | `nbg1`/`fsn1`/`hel1` – wird sonst aus dem Endpoint abgeleitet | nein |

Wichtig: Hetzner Object Storage verlangt **`region` = Location** (nbg1/fsn1/hel1),
Cloudflare R2 dagegen `auto`. Der Uploader leitet das automatisch ab.
R2-Keys sind hex 32/64 Zeichen, Hetzner-Keys 20/40 Zeichen – daran sind sie zu
unterscheiden (server/cloud.ts validiert R2 streng auf hex32/hex64).

### Cloudflare-API-Token (2026-09-18, gemessen)

Der Betreiber hat einen Cloudflare-API-Token bereitgestellt. Er liegt **nur** in der
gitignorierten `.env` (`CF_API_TOKEN`, `CF_ACCOUNT_ID`) — **kein Repo-Konsument**
(siehe SEC-P1-002 oben), sondern ein Betreiber-Werkzeug.

Gemessener Umfang (Probes gegen `api.cloudflare.com/client/v4`):

| Endpunkt | Ergebnis |
|---|---|
| `/accounts/<id>/tokens/verify` | 200, `status: active` |
| `/accounts/<id>/workers/scripts` | 200 — Worker können gelesen/ausgerollt werden |
| `/accounts/<id>/storage/kv/namespaces` | 200 (KV, im Account aktuell leer) |
| `/zones?name=audiomonastry.de` | 200 (Zone lesbar) |
| `/zones/<id>/dns_records` | **Authentication error** — **kein DNS-Zugriff** |

Konsequenz (live gemessen, siehe `docs/OPS_RUNBOOK.md`): der Token reicht für Worker-Deploy
und KV, aber **nicht**, um `origin.audiomonastry.de` auf die neue app-1-IP zu setzen — genau
das braucht der Wake (`POST /api/wire-fleet` → `dns.ok: false`). Für einen vollständigen
Wake-Pfad braucht es zusätzlich die Berechtigung `Zone → DNS → Edit` (oder einen eigenen
`origin`-A-Record, der die Floating-IP nutzt).

**Sicherheitshinweis:** Der Token wurde im Klartext übergeben. Er gehört nach getaner Arbeit
im Cloudflare-Dashboard rotiert; ein Commit enthält ihn nicht (`.env` ist gitignoriert).

---

## 6. spatialMONK

### 6.1 Architekturplan

*Quelle: `docs/architecture/spatialMONK_ARCHITEKTURPLAN_SSOT_2026-11-09.md`. Backlog (§11) und Reihenfolge (§13) stehen in `TODO.md` 5.6.*

**Projekt:** audioMONASTRY  
**Stand:** 2026-11-21 (aktualisiert – Code ist dem Dokument voraus)  
**Branch:** `main`  
**Status:** Architektur- und Implementierungsplan. **P0-Items sind implementiert; Dokument reflektiert den Stand vom 2026-11-09 nicht vollständig.**  
**Codebasis:** `main` @ `079ee46a` (66 Commits seit SSOT-Baseline `b7baff2b`)

> **Ziel:** Vorhandene 16-Plugin-Architektur bewahren, Parallelwege konsolidieren und spatialMONK zu einem zuverlässigen objektbasierten 2D-Spatial-Renderer mit binauralem Cue, echtem Mehrkanal-Output, Bassmanagement, Lautsprecherkalibrierung und deterministischer Vier-Nutzer-Synchronisation ausbauen.

#### 0. Evidenzstandard

- **CODE:** Befund aus eingesehener Repository-Datei.
- **RESEARCH:** Abgeleitet aus `Deep Research Spatial Hifi Audio.txt` (2026-11-09) und `24_2_Spatial_Audio_Whitepaper_v2.docx`.
- **DESIGN:** Beabsichtigte Änderung, nicht gegen die Audiohardware verifiziert.
- **VERIFY:** Tests, Messungen und Hörproben sind vor Release erforderlich.

Eingesehen wurden `src/audio/spatialBus.ts`, `src/audio/spatial/node.ts`, `src/core/spatial/spatialRenderers.ts`, `src/plugins/adapters/SpatialPluginAdapter.ts`, `src/plugins/pluginContract.ts`, Auszüge aus `src/components/am/SpatialRack.tsx` und `src/audio/worklets/spatialProcessor.ts`. Zusätzlich identifiziert: `src/core/audio/V2OutputGraph.ts`, `src/utils/audioEngine.ts`, `src/core/spatial/SpatialScene.ts`, `src/utils/spatialMath.ts`, `src/core/spatial/layouts.ts`, `scripts/spatial-regression.ts`. Der gesamte Live-Signalweg muss vor Codeänderungen weiter durchlaufen werden.

#### BINDENDER ARCHITEKTUR-OVERRIDE – 2026-11-09: Stereo-first, XY-only

**Diese Präzisierung hat Vorrang vor älteren Alternativen in diesem Dokument.**

- mixerMONK bleibt die kanonische Stereo-Summe. DJ, Recording, Stream, andere Nutzer, normale Kopfhörer und sämtliche anderen Ausgänge bleiben auf originalem Stereo – unabhängig von spatialMONK.
- spatialMONK bekommt nicht-destruktive, post-fader Signal-KOPIEN aus einem oder mehreren Mixerkanälen. Kein `disconnect(GLOBAL_MASTER)`, kein Eingriff in Mixer-Pan, Fader oder FX.
- Spatial-only-Dateien, Töne und Samples bekommen eigene Inject-Inputs, niemals heimlich einen Mixer/DJ-Kanal ersetzen.
- Der bearbeitete Spatial-Return kommt NUR in den **dedizierten Spatial-Main-Summing-Node** – nicht in den allgemeinen DJ-/Stereo-Master.
- Selektierte Dry-Kanäle werden im Spatial-Main durch ihre räumlich gerenderten Kopien ersetzt. Nicht selektierte Mixerkanäle plus FX-Returns bilden den Stereo-Bed. Vollständigen Mixer-Stereo-Master nicht parallel mit kopierten selektierten Dry-Quellen summieren.
- **ZWEI Raumachsen:** XY-Draufsicht mit X=links/rechts und Y=vorne/hinten, beide auf konstanter Ohrhöhe. Keine Z-/Elevation-Eingabe, kein 3D-UI und keine separate 360°-Kontrolle. Eine horizontale Lautsprecherumgebung darf intern Azimutwinkel aus XY ableiten, die UI zeigt nur den Raum.
- Nur der ausdrücklich gewählte räumliche MAIN-Ausgang erhält N-Kanal-Audio, nur bei nachgewiesener Hardwarefähigkeit. Alle anderen Outputs bleiben Stereo.
- Legacy `SpatialScene.applyRouting→cluster.connect(GLOBAL_MASTER)`, `routeChannelToSpatialInput→disconnect`, `SpatialBus.setPosition→setChannelPan` und `SpatialBus.setMode→globalStereoMute` widersprachen dem Auftrag und werden im Sidebranch abgesichert.

```text
mixerMONK ch1..8 ────────────────► STEREO MASTER ──► DJ / other users / stream / record
   │
   ├─selected channel copy────────────┐
   ├─unselected dry + FX stereo bed────┼──► Spatial Proxy/Renderer ─► Spatial Main (N channels)
   └─spatial-only injections───────────┘       ↑
                                  UI: simple top-down X/Y only
```

Neues passives Routing-Modul: `src/core/spatial/v2/routingPlan.ts`. Neues nicht-destruktives WebAudio-Tap-Grundgerüst: `src/core/spatial/v2/nonDestructiveTap.ts`. Beide sind **noch nicht** in den hörbaren V2LiveSink integriert.

#### 1. Verbindliche Architekturentscheidungen

1. **Kanonische Plugin-ID `spatial` bleibt unverändert.** Eine Plugin-Instanz bleibt verantwortlich; beliebig viele räumliche Audioobjekte dürfen darin existieren.
2. **Kein Big-Bang-Refactor.** `audioEngine`, V2-Graph, Mixer, Plugin-Contract, bestehende Worklets, PDC, Settings und Session-Sync werden schrittweise erweitert.
3. **Eine `SpatialScene`, ein graphweiter Routing-Owner und genau ein aktiver Renderer je Output-Bus.** Andere Render-Implementierungen können Offline- oder Fallback-Backends sein.
4. **Audio und Steuerung sind getrennt.** Im Audio-Callback keine JSON-Deserialisierung, Netzwerkaufrufe, React-Zugriffe, KI, Dateizugriffe oder unkontrollierte Speicherallokationen.
5. **2D ist Release-Ziel.** Binaural, Stereo und 4–24 horizontale Satelliten plus optional ein bis zwei Subwoofer. 3D-Elevation, WFS und 36-Lautsprecher-Raster bleiben Forschung.
6. **Rendering, Monitoring und Hardware unterscheiden.** Ein 24.2-Layout im UI ist kein Nachweis für 26 tatsächlich getrennt adressierbare physische Ausgänge.
7. **Der LFE-Kanal ist kein Positionslautsprecher.** Bassmanagement bekommt eigenen DSP mit Crossover, Phase, Pegel und Verzögerung.
8. **Stereo-Master bleibt funktional.** Neue Spatial-Routen dürfen die bestehenden 16 Plugins, die Standardwiedergabe und Aufnahme nicht brechen.

#### 2. Bestandsaufnahme und konkrete Risiken

| Priorität | Datei | Nachweis / Risiko |
|---|---|---|
| P0 | `SpatialPluginAdapter.ts` | In `onProcess` setzt Mono-Pan bei `pan !== 0` `channels[0].fill(0)`: **Mono-Audio wird stumm**. |
| P0 | `spatialBus.ts` | `ChannelSplitter(2)` aus Stereo-Master → L+R-Summe → N Kanal-Gains: **keine unabhängigen Audioobjekte pro Quelle**; Master-Upmix ist nicht Objekt-Rendering. |
| P0 | `spatial/node.ts` | `SpatialCluster.splitNow()` migriert Quell-Metadaten, aber nicht sichtbar alle bereits an Quell-Slots angeschlossenen AudioNodes: mögliche stille Quellen. |
| P0 | `spatial/node.ts` | Globales `modulePromise` statt AudioContext-gebundener Module-Loads; Fehlerzustände werden nicht zurückgesetzt. |
| P0 | `spatialBus.ts` | Erzeugte `splitter`, `sourceL`, `sourceR`, `monoSource` werden bei Rebuild/Reset nicht vollständig als zusammengehöriger Graph verwaltet: Lifecycle-/Doppelrouting-Risiko. |
| P1 | `spatialRenderers.ts` | `BinauralSpatialRenderer` nutzt primär ILD-Gains statt echter HRIR-Convolution/ITD-Renderqualität. |
| P1 | `spatialRenderers.ts` | Offline-`render()` erzeugt `Float32Array`-Allokationen trotz Header-Behauptung „keine Allokationen“. Nicht im Realtime-Callback verwenden. |
| P1 | `pluginContract.ts` | `spatial` derzeit Stereo-Channel-Insert, Latenz 0, `singleInstance: true`. N-Kanal-Main und reale Convolution-Latenz benötigen getrennte Capability-/Bus-Policy statt stillschweigender Vertragserweiterung. |
| P1 | `SpatialRack.tsx` | ON_TOP und SEPARATION unterscheiden parallele Stereo-/Spatial-Ausgänge; bei überlappenden Device-Kanälen drohen Summierungs-/Phasenprobleme. |
| P1 | Gesamtprojekt | `SpatialBus`, `SpatialNode/SpatialCluster`, `SpatialScene`, `spatialRenderers`, `SpatialPluginAdapter` und `public/wam/spatial/spatial-processor.js` sind mehrere teilweise überlappende Wege. Pro Betriebsmodus den tatsächlich hörbaren Signalweg nachweisen. |

**Besonders wichtig:** Der `SpatialNode` ist derzeit mit `outputChannelCount: [2]` aufgebaut; das ist ein Stereo/binauraler Worklet-Ausgang, kein physischer N-Kanal-Renderer.

#### 3. Architektur: verbindlicher Soll-Signalfluss

```text
Audio Sources: drop/song/drums/synth/instru/voice/sound/stem
    │
    ▼
Mixer Channels 1–8
    ├── Trim / Insert / Channel PDC / Fader / Solo / Mute
    ├── Post-fader FX send ──> effectMONK ──> FX Return
    ├── Stereo-Bed / Stereo Main ──> eqMONK ──> dspMONK ──> masterMONK
    │                                               └──> Stereo Output / Recorder
    └── post-fader Source Taps
         └──> spatialMONK Source Router (one audio owner)
              └──> Canonical SpatialScene + transport automation
                   ├── Binaural HRTF (personal headphone cue, 2ch)
                   ├── VBAP 2D (primary position panning, Nch)
                   ├── DBAP 2D (optional distributed-listener mode)
                   └── HOA 2D (optional diffuse/ambience beds)
                        └── N satellite bus
                             └── Calibrated speaker output matrix
                                  ├── satellite HPF / delay / EQ / trims
                                  ├── subwoofer LPF / summing / delay / phase
                                  ├── aligned N-channel output safety limiter
                                  ├── device channel capability + mapping
                                  └── monitor downmix (separate output)
```

**Doppelsummierung verboten:** Jeder physische Device-Channel besitzt genau einen autoritativen finalen Ausgabepfad. Stereo-Cue und Spatial-Main dürfen nur bewusst und nach nachvollziehbarer Output-Policy auf Hardware geroutet werden. Der Stereo-`masterMONK`-Limiter darf nicht als vermeintlicher N-Kanal-Limiter verwendet werden.

**Betriebsmodi:**
- `stereo-main`: bestehende Stereo-Kette ohne Änderung.
- `binaural-cue`: personalisierter Kopfhörer-Monitoring-Pfad, ohne zusätzliche physische Spatial-Kanäle.
- `spatial-main-exclusive`: objektbasierte N-Kanal-Hauptausgabe mit eigenem finalen Output-Gain.
- `stereo-monitor-plus-spatial-main`: nur bei explizit getrennten Geräte-/Output-Endpunkten.
- `offline-spatial-render`: deterministischer Export unabhängig von Gerätelimits.

#### 4. Kanonisches Datenmodell / SceneV2

```ts
export type SpatialObjectKind = 'mono' | 'stereo-pair' | 'bed';
export type SpatialAlgorithm = 'vbap2d' | 'dbap2d' | 'hoa2d' | 'binaural';
export type OutputPurpose = 'speaker-main' | 'headphone-cue' | 'offline-export';

export interface Vec2 { x: number; y: number } // metres: +X right, +Y front
export interface SpatialObjectV2 {
  id: string;
  sourcePluginId: string;
  channelId: string;
  kind: SpatialObjectKind;
  positionM: Vec2;
  gainDb: number;
  spread: number;                  // [0, 1]
  width: number;                   // [0, 2], stereo pair/bed only
  orientationDeg: number;
  distanceMode: 'normalized' | 'physical';
  enabled: boolean;
  mute: boolean;
  sends: { earlyReflections: number; lateReverb: number };
  automationLaneIds: string[];
}

export interface SpeakerV2 {
  id: string;
  positionM: Vec2;
  role: 'satellite' | 'subwoofer';
  physicalOutputChannel: number | null;
  trimDb: number;
  delayMs: number;
  polarity: 1 | -1;
}

export interface SpatialSceneV2 {
  schemaVersion: 2;
  revision: number;
  listenerM: Vec2;
  roomM: { width: number; depth: number };
  objects: SpatialObjectV2[];
  speakers: SpeakerV2[];
  renderAlgorithm: SpatialAlgorithm;
}
```

**Migration:** Vorhandene `SpatialScene`-/Plugin-Settings inklusive `spatialMONK-v1` automatisch und verlustfrei in v2 migrieren. Alte Presets weiterhin lesbar halten; neue Presets explizit versionieren; idempotente Migration testen. Physische Lautsprechergeometrie von normierten UI-Positionen trennen.

#### 5. DSP: VBAP-2D als primärer Renderer

1. Nur `satellite`-Lautsprecher in VBAP-Paare einbeziehen.
2. Azimut aus realen Lautsprecherpositionen zum Hörer berechnen; nach 360° sortieren und Wrap-Around-Paar bilden.
3. Für ein Audioobjekt das einschließende Lautsprecherpaar bestimmen.
4. Zweidimensionale Basis invertieren; negative Werte gegen Null clampen; bei degenerierter Geometrie deterministisch nearest-speaker wählen.
5. Amplituden `sqrt(g0*g0 + g1*g1)` normalisieren; Pegel-/Energieverhalten separat messtechnisch überprüfen.
6. Pro Source die Gains sample-/blockgenau interpolieren. Keine Sprünge bei 359°→0°, schnellen Richtungswechseln oder Layoutänderungen.

```ts
interface SpeakerDirection { id: string; azimuthRad: number; x: number; y: number }

function vbapPair(sourceAzimuthRad: number, pair: [SpeakerDirection, SpeakerDirection]) {
  const [a, b] = pair;
  const dX = Math.sin(sourceAzimuthRad);
  const dY = Math.cos(sourceAzimuthRad);
  const determinant = a.x * b.y - b.x * a.y;
  if (Math.abs(determinant) < 1e-7) return null;

  let ga = (dX * b.y - b.x * dY) / determinant;
  let gb = (a.x * dY - dX * a.y) / determinant;
  ga = Math.max(0, ga);
  gb = Math.max(0, gb);
  const norm = Math.hypot(ga, gb);
  if (norm < 1e-9) return null;
  return [ga / norm, gb / norm] as const;
}
```

Die Funktion ist ein algorithmischer **Baustein** und setzt korrekt vorab ausgewählte, normierte Lautsprecherrichtungen voraus. Keine komplette Layout-/Renderer-Implementierung und keine akustische Validierung.

**DBAP:** Physische Entfernungen statt Sweet-Spot-Richtungsgewichte, mit definiertem Mindestabstand, Rolloff, Normierung und Spektral-/Pegeltest. **HOA:** 2D horizontale Harmonische mit `2N+1` Komponenten für Ordnung N; objekt- und bed-basierte Nutzung, eindeutiges Decoder-Layout. **WFS:** Nicht im ersten Release.

#### 6. Binaural-HRTF und SpatialNode

`SpatialNode` bleibt binauraler Kopfhörerpfad. Ziel: SOFA/AES69-kompatible HRIR-Datensätze, HRTF-Interpolation, echte ITD/ILD, Convolution, definierte Tail-Länge und gemeldete Latenz. Qualität `low/medium/high` bekommt hör- und messbare Unterschiede; kein „high“ allein aufgrund eines Qualitätslabels.

Stand 2026-12-15 (Monitor, TODO 5.2): `virtualBinauralMonitorProcessor` faltet optional (Schalter „🎧 3D“ in „Dein Monitor“, privat, nur Arbeitsspeicher) die Satellitenframes der `VirtualSpatialOutput` mit gemessenen HRIRs (MIT KEMAR compact, Elevation 0°, `src/core/spatial/v2/hrir/`) je Lautsprecherrichtung relativ zum Hörer minus Kopf-Yaw: UPOLS-FFT (B = 128, 128 Taps @ 48 kHz / 256 @ 96 kHz, andere Raten per Kaiser-Sinc), lineare Interpolation zwischen 5°-Messrichtungen, 20-ms-Überblendung bei Richtungswechsel, eigene Lautstärke, Spitzenbegrenzer −1 dBFS; Faltung ohne Zusatzlatenz. Aus = bitgleicher bisheriger ITD/ILD-Stereo-Renderer. Subs gehen nicht in den Binauralzweig (Satelliten sind Vollbereich). Ausgabe folgt dem Monitor-Ausgang des AudioContext; eigenes Kopfhörergerät (`startOnDevice`/`setSinkId`) ist API, nicht in der UI.

Stand 2026-12-29: Neben „🎧 3D“ lässt sich ein eigenes Kopfprofil als SOFA-Datei laden (`sofaHrirSet.ts`, Leser `jsfive`, gemeinfrei, nur bei Bedarf geladen; bleibt bis zum Neuladen im Arbeitsspeicher). Genutzt werden die Messrichtungen auf Ohrhöhe (höchstens ±10°, Lücken höchstens 20°), umgerechnet auf 5°-Raster ohne Spiegelung, 5,3 ms Länge, Pegel wie der Standardkopf; Ankunftszeit und Verlauf werden getrennt gemittelt. Unbrauchbare Dateien werden mit Grund abgelehnt, das alte Profil bleibt. Der Regler „Raum“ (`monitorRoom.ts`, persönlich gespeichert, Standard 0) fügt Entfernung (1/r, Gesamtleistung gleich), vier Wandreflexionen je Lautsprecher und einen kurzen Nachhall (0,25–0,6 s nach Raumgröße) hinzu. Beides nur im privaten Kopfhörerweg. Höhenrichtungen bleiben außerhalb des 2D-Ziels.

Browser-Nachweis 2026-12-29 (`tests/e2e/spatialFourUsers.spec.ts`, echtes Chromium, im Nightly gegen die gebaute App): vier Nutzer gleichzeitig mit je 32 Kanälen, Kopfhörer-3D und Raum ohne fehlenden Block, Anzeigeverzug unter 40 ms; Lock, Übergabe und Wechsel 32 → 16 → 24 kommen bei allen an; 12/16/24/32 bei 48 und 96 kHz in Echtzeit. Der Monitor startet mit dem ersten Ton des jeweiligen Browsers. Demo-Bahnen laufen im Monitor jedes Nutzers (`spatialDemoFollower.ts`), nicht nur beim Halter. Stille Lautsprecher überspringt die Faltung.

Bedienung und Lebenszyklus (2026-12-29):
- **Eine Bahn für alle:** Demo-Bahnen, die vier Effekt-Tasten und aufgezeichnete Bahnen (PLAY) sind derselbe Session-Stand (`demoMotion.ts`; Aufnahme als Art `path`, die Punkte stehen einmal unter `recordedPaths`). Sie laufen sample-genau im Monitor jedes Nutzers und laufen weiter, wenn das Plugin den Halter wechselt. Nur der Halter startet und stoppt.
- **Effekt-Tasten:** Text der Taste liegt im Plugin-Stand (`effectSlots.ts`), geprüft durch dieselbe Regel wie das Textfeld (`motionCommand.ts`, kein KI-Modell). Unverständliches wird nie gespeichert oder ausgeführt.
- **Andere Satellitenzahl:** `switchPlan` baut den neuen Monitor, während der alte spielt, und blendet über (gemessen rund 20 ms leise). Quellen und Bahnen wandern mit; der trockene Stereo-Weg springt nicht mehr dazwischen.
- **Echte Kanalzahl, Zuordnung und Status** stehen im Gerätefenster („GERÄT PRÜFEN“): Anschlüsse je Gerät frei bis 256, Subs eingeschlossen. `deviceMap` ordnet nur den virtuellen Ausgang. Die Live-Anzeige misst vor der Einmess-Korrektur des Geräts.
- **Barrierefreiheit:** axe-core ohne Befund in allen vier Reitern bei 1280 und 390 px; Live-Fenster mit Pfeiltasten verschiebbar, Escape schließt; „Reduzierte Bewegung“ zeigt die Bahn in Schritten von 0,5 s, der Ton bleibt gleich.

**Fix: Worklet-Modul-Laden pro AudioContext:**

```ts
const moduleLoads = new WeakMap<BaseAudioContext, Promise<void>>();

export function ensureSpatialModule(ctx: BaseAudioContext): Promise<void> {
  const existing = moduleLoads.get(ctx);
  if (existing) return existing;
  const p = (ctx as AudioContext).audioWorklet.addModule('/worklets/spatialProcessor.js');
  moduleLoads.set(ctx, p);
  p.catch(() => { if (moduleLoads.get(ctx) === p) moduleLoads.delete(ctx); });
  return p;
}
```

**Cluster:** Bis zur vollständig implementierten Rewire-/Crossfade-Migration automatische Splits deaktivieren. Beim Split müssen Quellverbindungen, Slot-Belegung, Source-State und Zeitachse gemeinsam und atomar auf den neuen Worklet-Eingang umziehen. Validierungsziel: kein verlorenes Audio und keine doppelten Signale.

#### 7. P0: Mono-Pan-Bug

In `src/plugins/adapters/SpatialPluginAdapter.ts` muss die `channels[0].fill(0)`-Verzweigung im Mono-Pan-Pfad entfernt werden. Ein Mono-Block kann innerhalb eines Mono-Containers keine Stereo-Seitenrichtung repräsentieren; entweder unverändert durchreichen und Stereo-Panning nach dem expliziten Mono→Stereo-Router ausführen oder einen erwarteten Stereo-Output des Renderers erzeugen. **Niemals den Mono-Buffer stummschalten.**

Testen: Pan = -1, -0.5, 0, 0.5, 1; Mono-Signal muss in jedem Fall erhalten bleiben. Zusätzlich Tests für Stereo-Balance vs echtes Mono-Position-Panning mit definierter Pan-Law.

#### 8. Output-Routing, PDC, Bassmanagement, Calibration

**Ausgabegeräte (2026-12-28):** Kette Lautsprecher → logischer Kanal (SAT01..SAT32, SUB01..SUB02, fest) → Anschluss am Gerät. `deviceMap` bleibt die Zuordnung Lautsprecher → logischer Kanal; Anschlüsse und Rate liegen je Gerät als Profil in `room.output` (Session, `deviceProfile.ts`). Der Schlüssel ist der Gerätename, weil Browser-IDs je Rechner anders sind; namenlose und gleichnamige Geräte sind gesperrt. Vertrag in `outputAdapter.ts`: Rate, Kanalzahl und Zuordnung gelten genau so oder gar nicht, Netzwerkgeräte nur mit eingerasteter Uhr, bei Geräteverlust Stopp ohne Ausweichen. Echter Adapter ist `webAudioSpatialOutput.ts` (höchstens 32 Kanäle, Gerätetakt für den Browser nicht lesbar). Testton −30 dBFS nur auf Klick, nach Geräteprüfung und bestätigter Sicherheitsabfrage. Keine Hardwarefreigabe.

**Musik auf das Gerät (2026-12-29):** `spatialDevicePlayback.ts` nimmt den virtuellen Ausgang (alle Satelliten und Subs) und gibt ihn auf Knopfdruck auf das gewählte Gerät dieses Rechners, erst wenn jeder Kanal bestätigt und die Sicherheitsabfrage gesetzt ist; 1 s Einblenden. Studio und Gerät haben eigene Takte: `driftResampler.ts` regelt über den Vorrat am Gerät (Ziel 150 ms) höchstens 0,1 % nach und wandelt zugleich die Rate. Der Verzug (rund 0,2 s, angezeigt) betrifft nur diesen Lautsprecherweg, nicht Main, PA oder Kopfhörer. Gerät verloren, Rate/Anschluss/Kanalzahl geändert oder Monitor neu aufgebaut: Stopp mit Hinweis, kein Ausweichen. Geprüft gegen simulierte Geräte mit ±400 ppm; ein echtes Interface steht aus.

**Einmessen (2026-12-29):** Assistent unter dem Ausgabegerät (`SpatialCalibrationPanel.tsx`, Rechnung `roomMeasurement.ts`, Browser-Aufbau `webAudioMeasureRig.ts`). Logarithmischer Sweep je Kanal (−40 bis −18 dBFS), Entfaltung zur Impulsantwort, mindestens drei übereinstimmende Wiederholungen, 1–5 Mikrofonpositionen (Laufzeit und Polarität nur vom Hörplatz). Bezugslautsprecher am Anfang und Ende gleicht Taktabweichung aus. Abgelehnt wird bei Übersteuerung, unter 15 dB Rauschabstand, Streuung über 0,2 ms/1 dB, verlorenem Zeitbezug oder aktivem Sprachfilter; eine Laufzeit, die mehr als 2,5 ms vom Raumplan abweicht, gilt als vertauscht. Mit Kalibrierdatei (TXT/FRD) Oktavbänder, ohne nur drei grobe Bänder; nie absoluter Schalldruck. Die Korrektur (`profile.calibration`) senkt nur ab, verzögert höchstens 30 ms und dreht Polarität; Subs bekommen nur die Laufzeit aus dem Raumplan. Sie wirkt ausschließlich vor dem Gerät, hat A/B und Verwerfen und fällt bei geändertem Anschluss weg. Kein EQ-Vorschlag.

**Speaker-Mapping:** `physicalOutputChannel` wird erst aktiviert, wenn ein tatsächlicher Hardware- oder Bridge-Output nachweislich alle benötigten unabhängigen Kanäle unterstützt. Browser `ChannelMerger` garantiert keine 24.2-Hardwareausgabe. Stereo-Fallback sichtbar machen; verfügbare Kanäle und das ausgewählte Gerät über eine Capability-Abfrage validieren.

**Bassmanagement:** Erst Satelliten-VBAP berechnen, danach Frequenzbandrouting auf Satelliten-Hochpass und Subwoofer-Tiefpass. Startpunkt: Linkwitz-Riley 4. Ordnung, konfigurierbarer Crossover z. B. 80 Hz, getrennte Sub-Gains/Delays/Polarity, Headroom und limitergeschützte Testsignale. Filterphase, summierte Übertragungsfunktion und Raumakustik mit Impuls-/Sweepmessungen validieren. LFE-Inhalte und umgeleitete Satellitenbässe getrennt definieren.

**PDC:** Jeder Worklet-/FIR-/Limiter-/Frequenzweichen-Pfad liefert `latencyFrames(sampleRate)`. Bereits bekannter Stereo-Master-Lookahead in `pluginContract.ts`: 240 Frames bei 48 kHz. Keine implizite Latenz 0 bei aktivem Lookahead/FIR. Alignments vor Mehrweg-Summierung und Recorder-/Cue-Tap durchführen; Delay bei Sample-Rate-Wechsel neu bestimmen.

**Speaker Calibration:** Lautsprecher-ID, physische Position, Kanalbelegung, Gain, Delay, Polarität, EQ und Messprofil versioniert speichern. Direkte elektronische „0 dB“-Kalibrierung ersetzt keine reale Raummessung. Eine sichere Testsignalfunktion mit Pegelbegrenzung ist Pflicht.

#### 9. Kollaboration bis vier Nutzer

Die Scene-Commands sind der gemeinsame Zustand, das Audio bleibt beim graphverantwortlichen Client/Host. Jedes Kommando trägt `opId`, `actorId`, `sceneRevision`, `objectRevision`, `transportEpoch` und einen geplanten Audiotimestamp. Server validiert Besitz, Rechte, Revision und Update-Rate. Gleicher Parameter desselben Objekts: deterministische Konfliktregel oder kurzer Parameter-Lease; verschiedene Objekte unabhängig. Layout-/Device-Mapping nur Host/Owner.

Stand 2026-12-16 (SP-P2-03): Der Server vergibt die Revision (Session-Zähler, streng monoton) und stempelt sie in `room.revision`. Jeder Settings-Schreibvorgang trägt `baseRevision`; ist sie älter als der Serverstand und hat seither ein anderer Akteur (Nutzer, KI-Generation oder Undo) geschrieben, lautet die Antwort `stale` → Client-Resync. Gewählt ist Abweisen statt Zusammenführen, weil der Raumstand als Ganzes vom Halter geschrieben wird und ein Merge mit dem Stand eines Vorhalters dessen Änderungen ohne Halterrecht übernähme; Folgesendungen desselben Akteurs bleiben linear. Halter-/Delegationsprüfung unverändert. Beleg: `tests/spatialRoomRevisionConflict.test.ts` (4 Clients, 10 000 Änderungen, fester Seed).

Bewegungsupdates über Netzwerk koaleszieren (z. B. 20–60 Hz); samplegenaue Interpolation im Renderer. Rejoin: Snapshot + Revision + Delta-Replay. Doppelte/alte Nachrichten ignorieren. KI-Text→Trajectory nur über validierte, rücknehmbare Commands; kein KI-Code im Audio-Thread.

#### 10. UI und Betriebsmodi

`SpatialRack` und `SpatialScene` behalten ihre UI-Rollen, verwenden aber dieselbe kanonische Szene. Anzeigen: Objektpositionen/IDs, reale Raummaße, Lautsprecher- und Sub-Positionen, aktive Algorithmen, physische Kanäle, „simuliert“ vs „hardware-active“, Clip-/Peak-/RMS-Anzeigen, Monitoring-Modus, PDC und Device-Fallback.

`ON_TOP` wird nur als **Stereo monitor + spatial main** angeboten, wenn die Ausgangspfade getrennt und technisch unterstützt sind. `SEPARATION` wird eindeutig **Spatial main exclusive**. UI-Behauptungen „hörbar/24.2“ an echte Engine- und Device-Telemetrie koppeln.

#### 12. Test- und Release-Gates

1. **DSP:** Impuls, Sinus, Rosa Rauschen, Sprache, Percussion, Stereo-Beds, 0°/90°/180°/270°, Sweep und 359°→0°, NaN/Inf/Clipping, gain-normalisation.
2. **Objekte:** zwei Quellen gleichzeitig mit verschiedenen Positionen; post-fader Send/Return, mute/solo/PDC, Stereo-Bed-Erhalt.
3. **Audioqualität:** Stereo-Monokompatibilität, Azimutfehler, Front/Back-Fehler, Timbre-/Kammfilter-Effekte, Sub-Crossover-Phase, korrekte Lautheit.
4. **Routing:** 2, 8, 16, 24+2; Ausgabegerätwechsel/Unplug/Replug; kein doppelter Stereo-/Spatial-Pfad; 44.1/48/96 kHz.
5. **Langlebigkeit:** 100 Layoutwechsel, 30 Minuten Live-Rendering, 32 aktive Quellen, keine Zombie-Nodes oder CPU-/Speicherzunahme.
6. **Echtzeit:** AudioWorklet-Underruns, CPU-p95/p99, HRTF-Convolution, IR/FFT und Fallbacks auf schwacher CPU.
7. **Kollaboration:** vier Nutzer gleichzeitig, gleiche/verschiedene Objekte, Out-of-order, Reconnect, Rechteverletzung, Undo und Transport-Drift.
8. **Hardware-Hörprobe:** echten Mehrkanal-Ausgang und Lautsprechermapping mit Messtechnik nachweisen. **Grüne Unit-Tests allein erlauben kein „produktionsreif“.**

**CI-Gates:** `tsc`, Lint, Unit, deterministischer Offline-WAV-Render, Graph-Topologie, Channel-Mapping, Lifecycle-Soak, Browser-Integration. **Release-Gate:** echte N-Kanal-Hardwaretests und akustische Messungen.

#### 14. Fachliche Quellen

- `Deep Research Spatial Hifi Audio.txt` (2026-11-09): VBAP/PEP, DBAP, HOA, WFS, objektbasierte DAW-Integration, ADM-OSC, Audio-over-IP, HRTF, psychoakustische Messanforderungen.
- `24_2_Spatial_Audio_Whitepaper_v2.docx`: 24+2-Raum- und Lautsprechermodell, VBAP/DBAP/HOA, Bassmanagement, Kalibrierung und Integration.
- audioMONASTRY-Repository (`main` @ `b7baff2b7d65a85b20f668bcda252203a6df426f`), Dateien unter Abschnitt 0.
- Normative Referenzen bei der Implementation gegen Primärtexte prüfen: ITU-R BS.2076/ADM, AES69/SOFA, W3C Web Audio / AudioWorklet, AES67 und bei externer Broadcast-Infrastruktur SMPTE ST 2110 / ST 2022-7.

**SSOT-Endzustand:** spatialMONK ist die kanonische räumliche Szene innerhalb der bestehenden DAW. Ein klarer Audio-Graph erzeugt definierte, getrennte Stereo-, Binaural- und N-Kanal-Ausgänge. Automationen, Kollaboration, Kalibrierung, PDC und reale Hardwarefähigkeiten werden explizit und testbar verwaltet.

---

#### Decision Lock 2026-11-09 — quadratischer Raum, ausschliesslich XY / Ohrhoehe

**Diese Produktentscheidung ersetzt widerspruechliche 3D-/Hoehen-/Kreisraum-UI-Hinweise in frueheren Planungsabschnitten.** 360-Grad-Azimute duerfen intern fuer horizontales Panning berechnet werden; sie begruenden weder eine kreisfoermige UI noch Hoehenlautsprecher.

1. **Raum:** ausschliesslich Quadrat mit einer exakt angegebenen Seitenlaenge `sideM`, zweiachsiges Koordinatensystem `x/y` in realen Metern, Mittelpunkt `(0,0)`, `+x` rechts, `+y` vorne. Elevation/Z fuer spatialMONK V2 nicht vorsehen. Legacy-`el` bleibt voruebergehend nur fuer Alt-Presets/Kompatibilitaet erhalten, UI und Motion setzen Hoehe konstant auf 0.
2. **UI:** quadratische Draufsicht mit massstaeblichen Lautsprechern, frei verschiebbaren Quellen und manueller Bearbeitung jeder LS-`x/y`-Position. Geometrie von der Anzahl abhaengig; im ersten Release Auswahl 12/16/18/24 Satelliten sowie 0/1/2 getrennte Subs. 3D-Ansicht und Hoehenregler entfallen.
3. **Referenzaufstellung:** gleichmaessige Positionen **auf dem Quadrat-Rand** (kein runder Lautsprecherring); die Perimeter-Schrittlaenge ist `4 * sideM / satellites`. Bei 4 m und 16 Satelliten: 1,000 m. Beispielhafte Korrektur fuer den zentrierten Hoerer: `rMax = max(hypot(x_i, y_i))`, `delay_i = (rMax - r_i)/343.2*1000 ms`, `trim_i = 20log10(r_i/rMax) dB`. **Nur Modellvorschlaege, nie automatische Hardwarekalibrierung.** User-Messungen gehen vor; die drei erwaehnten BWP-Fotos mit Rechnungen liegen in dieser Arbeitsumgebung nicht vor und koennen nicht als ausgelesene Referenz behauptet werden.
4. **Bewegungen:** Kreis clockwise/counterclockwise, gerade links/rechts und vorne/hinten, Links-Rechts-Links-Rechts, Diagonale, quadratischer Umlauf, 2D-Acht und Mitte. Ein Kreis ist hier ausschliesslich eine **Trajektorie eines Audioobjekts im quadratischen Raum**, keine Kreis-UI und kein raeumlicher 3D-Aufbau. Vier frei belegbare Aktionsbuttons bekommen ihre Funktionen ueber Dropdown; Dauer/Radius/Loop einstellbar.
5. **Effektbeschreibung:** Textfeld mit sicherer, begrenzter, deterministischer Erkennung vordefinierter Trajektorien. **Kein generatives KI-Versprechen** und keine natuerlichsprachliche Codeausfuehrung. Spaeter kann ein KI-Agent denselben validierten Motion-Command-Vertrag fuellen.
6. **Audio-Proxies:** Ein oder mehrere aktuelle mixerMONK-Kanaele duerfen `post-fader` als eigene Signale parallel abgezweigt werden, ohne das normale Stereo fuer DJ/Stream/Record/Collaboration zu unterbrechen. Nur der exklusiv freigegebene `Spatial-Main`-Ausgang wird N-kanalig. Selektierte Dry-Signale werden in Spatial-Main aus dessen Stereo-Bed entfernt (sonst Double-Summing), nichtselektierte Tracks und FX-Returns bleiben Bed; reine Spatial-Injections werden separat gemischt. Kopie startet **stumm (Gain 0)** und wird erst nach geprueftem Return-/Device-/PDC-Vertrag freigegeben.
7. **Implementierungsstatus:** `src/core/spatial/v2/{squareRoom,motion,model,vbap2d,routingPlan,nonDestructiveTap,physicalRouting}.ts`, `src/components/spatial/SpatialRoomEditor.tsx`, `src/components/am/SpatialRack.tsx` (einzige spatial-Komponente; `SpatialScene.tsx` am 2026-12-15 entfernt), `tests/spatialSquareMotion.test.ts` und `tests/spatialProxyRouting.test.ts` enthalten die vorbereiteten Grundbausteine. Bis zum LiveSink-/ChannelTap-/PDC-/Hardware-Nachweis ist der V2-Multichannel-Output nicht produktiv aktiv.

**Offene Architektur-Gates:** alten Live-Sink pro Kanal zur neuen Proxy-Registry ueberfuehren (keine Tone-No-Op-Taps); Szenen-/Motion-State viernutzerfaehig persistieren, zeitstempeln und konfliktarm synchronisieren; UI-Preview in samplegenaue RT-Automation uebertragen; geometrische und physische LS-Profile getrennt validieren; reale N-Kanal-Output-Hardware messen.

### 6.2 Club-Setup 12/16/24/32 (v3)

*Quelle: `docs/architecture/spatialMONK_CLUB_SETUP_SSOT_V3.md`.*

#### Canonical requirements
- Independent room width X and depth Y, measured between the speaker boundaries; not necessarily square.
- Four fixed satellite counts: **12 / 16 / 24 / 32**. No 2/18 in the new *club setup selector*. Older engine layout IDs are retained for backwards compatibility and stereo/DJ monitoring.
- Four-wall plan: 12 = 3 per wall; 16 = 3 per wall + 4 corners; 24 = 5 per wall + 4 corners; 32 = 7 per wall + 4 corners. Corner counted once.
- Two existing front stereo speakers may be entered as real X/Y coordinates, locked, and consume two of the selected satellite slots. They are **not additional channels**.
- Optional 0/1/2 subwoofers use dedicated outputs and bass management; not counted as satellites.
- All source and speaker positions are 2D at ear height. Listener location defaults to centre but is adjustable in planner API.
- Speaker positions and actual device output mapping must be separate. No device assignment is inferred from physical position.
- Preserve existing mixerMONK/DJ stereo bus; Spatial Main is independent, fed by non-destructive taps and separate injections.

#### Calculations
For each speaker i and listener L:
- Azimuth = atan2(x_i - x_L, y_i - y_L) in degrees modulo 360.
- Distance = hypot(x_i - x_L, y_i - y_L).
- Reference geometric delay = (max_j distance_j - distance_i)/343.2 * 1000 ms.
- Idealized free-field relative level = 20 log10(distance_i / max_j distance_j) dB.
- Adjacent-channel equal-power interpolation: g_i = cos(t*pi/2), g_j = sin(t*pi/2), with t = fraction of the angular interval between neighbours.
- Angular gaps must sum to 360°; the room's rectangular shape means uniform wall spacing is **not** equal to uniform angular spacing.
- These are theoretical suggestions only: they do not account for directivity, reflection, absorption, amplifier gain, speaker frequency response or device latency. Do not apply as final correction.

#### Implemented in this commit
- `src/core/spatial/v2/clubPlanner.ts`: pure, deterministic rectangular planning, fixed stereo positions, 12/16/24/32 wall quotas, geometric metadata, adjacent-channel constant-power panning and safe channel probe schedule (no playback).
- `tests/spatialClubPlanner.test.ts`: rectangular room configurations, fixed L/R, exact channel counts, pan power, angle coverage and validation.
- Output setup registries must include 32.0/32.1/32.2; existing 12/16/24 layouts remain backward compatible.
- Unified 2026-12-15: `src/core/spatial/v2/roomSetup.ts` (one room state: X/Y, 12/16/24/32 satellites, 0–2 subs, measured L/R anchors, editable/locked corrections, source positions, device map; min-distance/outside/device-conflict warnings instead of silent moves; migration from the old club and square states, 18 → 16; the old state stays untouched until the holder confirms the new channel count, `legacyRoomConversion`) and `src/components/spatial/SpatialRoomEditor.tsx`, stored in the spatial plugin session settings section `room` (holder/delegation writes only). The old square `SpatialXYRoomController` and `SpatialClubSetup` are removed.
- Rest 2026-12-15: source positions live only in `room.sources` (metres); `SpatialRack` derives the normalized XY view and migrates old `objects` (±1) once (`migrateRackObjects`, holder writes). The registry component for `spatial` is `SpatialRack`; the old `SpatialScene.tsx` (second writer with another format in the same key) is removed. The session key `spatial` holds `{setup, mode, enabled, recordedPaths, room, demo}`.
- Demo control 2026-12-15: `src/core/spatial/v2/demoMotion.ts` (pure; FRONT/REAR/LEFT/RIGHT, front↔back, circle, diagonal, square, figure-eight, off, solo on an existing satellite only). Motions are periodic (no jump at loop end), stay inside the room, and are a function of the session section `demo` plus server time, so every user sees the same path; only the holder/delegation writes `demo` and drives the engine. Audio: the holder sends the session demo state once (`spatial-demo`, start converted to AudioContext time) and `V2PreStereoSpatialBus.setDemoMotion` renders the path per sample in the worklet via `fillDemoMotionBlock` + non-allocating `adjacentPan2DInto` (fade-in over one block from the previous gain vector, stop continues the static ramp from the last path gain; path time keeps running during silence). The UI rAF only drives display and the legacy path. Legacy `SpatialBus.setPosition` now uses a fixed 20 ms linear ramp (`rampSpatialGain`). Pan gains are exactly 0/1 at segment ends. Not done: solo level limiting (no per-source gain path), since 2026-12-15 demo, bus and monitor share the room plan.
- VISUALISIEREN 2026-12-15: `SpatialLiveVisualizer` draws the corrected layout (`planRoomLayout`: anchors, overrides, subs), IDs, listener, live source positions, true aspect ratio (4×12 / 12×4), warnings and invalid routing (`routingIssueIds`: conflicts, unmapped outputs once any output is mapped). Window position is a personal preference (`PERSONAL_KEYS`, since 2026-12-29).
- Real measurement 2026-12-15: `src/core/spatial/v2/postRouterMeter.ts`. Path: V2 renderer → `V2PreStereoSpatialBus` (post-channel-strip, post-channel-assignment) → `SpatialPcmTransport` → monitor worklet → `PostRouterMeterWriter` (preallocated, no allocation, no MessagePort in render) → 8-slot seqlock ring (SharedArrayBuffer) → `PostRouterMeterReader` polled at 25 Hz on the main thread (`LocalBinauralMonitor`) → `spatialMeterBridge.ingestSnapshot` → visualizer. Per satellite: peak, RMS, LED (≥ −72 dBFS, never for disconnected/unassigned), clip, muted/unassigned (main-thread status message), disconnected (no input), underruns (stale transport block), snapshot age in ms (render-end frame vs. AudioContext clock). The old per-2048-frame `postMessage` meter is removed. Limits: measured point is the monitor input, i.e. before physical calibration (trim/polarity/delay is offline-only) and before any device; mute status comes from the room since 2026-12-15 (see room wiring). Channel identity tests at this PCM for 12/16/24/32: `tests/spatialChannelIdentity.test.ts`.

- Room wiring 2026-12-15: `src/core/spatial/v2/roomMonitorPlan.ts` derives ONE plan from the session `room` (size, 12/16/24/32, corrected positions, anchors, subs; bus channel = azimuth order of the corrected positions) for the auto monitor, `V2PreStereoSpatialBus`, the post-router meter and the visualizer. `SpatialAutoMonitor` reads the room via `spatialMonitorState` (no own 8×8/16 plan). Same satellite count: plan swapped by message (`spatial-plan` / monitor `plan`), bus buffers preallocated for 32, no allocation in `process()`; changed count rebuilds monitor/transport/ring (channel-bound). Mute/solo: `room.muted` / `room.soloId` (holder/delegation writes) → `spatial-channel-gains` (10 ms linear ramp, values clamped 0..1) and meter status flags; solo is capped at −6 dB (`SOLO_GAIN_CAP`), demo solo also caps the source gain. `deviceMap` → `resolveRoomOutputRouting` (empty = identity; otherwise only mapped satellites are output, unassigned/conflicting flagged) – not yet connected to a live device output. Tests: `tests/spatialRoomWire.test.ts`.

- Text → Bewegung 2026-12-29 (SP-P3-02): `motionCommand.ts` übersetzt feste Stichwörter (keine KI) in einen geprüften Demo-Befehl; erst Vorschau der Bahn, dann ÜBERNEHMEN (nur Halter), dann RÜCKGÄNGIG. Demo-Zustand kennt dafür `mirror` (Gegenrichtung) und `endPhase` (einmaliger Ablauf). Die Lage des Live-Fensters ist eine persönliche Vorliebe (`PERSONAL_KEYS`), nicht Teil der Session.
- Export ohne Gerät 2026-12-29: `offlineRender.ts` rechnet mit demselben Bus und derselben `VirtualSpatialOutput` wie live, deshalb bitgleich wiederholbar. Dateien sind 24-Bit-WAV mit ADM-Angaben (`multichannelWav.ts`, BS.2076 „DirectSpeakers“, ein Kanal je Lautsprecher und Sub): Testspur Kanal-ID, Testspur Bewegung und Mitschnitt des laufenden Ausgangs (`spatialRecorder.ts`, höchstens 60 s, nur Arbeitsspeicher, fehlende Blöcke werden Stille und gezählt). CAF gibt es nicht: WAV trägt 34 Kanäle.
- Messverlauf 2026-12-29: `meterHistory.ts` hält die letzten 60 s je Lautsprecher aus der echten Post-Router-Messung, Anzeige und CSV im Live-Fenster. Messpunkt liegt vor dem Gerät.
- Panning-Gesetz 2026-12-16 (SP-P1-02): `room.panLaw` (Session, Halter/Delegation schreibt; alte Stände ohne Feld → Default) wählt `equal-power` (Equal-Power-Interpolation über den Azimut, `adjacentPan2DInto`) oder `vbap2d` (exakter 2D-VBAP, `src/core/spatial/v2/vbap2d.ts`: Paarwahl über den Azimut relativ zum Hörplatz, Wrap über 360°, Gains per vorberechneter 2×2-Inverse, g1²+g2²=1; Quelle auf Lautsprecher → exakt dieser Kanal, kollineare Paare übersprungen, Lücke ≥ 180° → Equal-Power im Paar, Quelle am Hörplatz → 0°). `roomMonitorPlan` trägt das Gesetz als `plan.panLaw`; `V2PreStereoSpatialBus` baut den Panner (`panLaw.ts`, `PlanPanner`) beim Planwechsel (Nachricht), `panInto` ohne Allokation im Render; Wechsel blendet statisch und in der Demo-Bahn innerhalb eines Blocks vom alten Gewichtsvektor über. Die Offline-Referenz `calculateVbap2dGains` nutzt dieselbe Tabelle. Auswahl im Raum-Editor („Panning“). Tests: `tests/spatialVbapPanLaw.test.ts`.

#### Panning-Qualität (Simulation 2026-12-16, geschätzt, nicht gemessen)
Modell `src/core/spatial/v2/panQuality.ts`: Freifeld, frequenzunabhängig, 1/r-Abstandsgesetz, Energievektor rE (Gerzon) je Hörplatz, Lokalisationsfehler = Winkel rE ↔ Richtung zur Soll-Quelle (Quelle auf dem Lautsprecherrand im Sweep-Azimut vom Zentrum aus), 360°-Sweep in 1°-Schritten; Pegelschwankung = max − min der Summenenergie über den Sweep (enthält den Abstandseffekt des näher rückenden Rands). Kein Präzedenzeffekt, keine Laufzeit, keine Raumreflexionen. DBAP nach Lossius (a = 1, Unschärfe 0,2 m, Σg² = 1). Außermittig = 8 Plätze eines 3×3-Rasters ohne Zentrum bei ±50 % bzw. ±75 % der halben Raumseite.

8×8 m, 16 Satelliten (Default-Raum):

| Verfahren | Zentrum Fehler Ø/max | außermittig ±50 % Fehler Ø/max | rE Ø ±50 % | Pegel max ±50 % | außermittig ±75 % Fehler Ø/max | rE Ø ±75 % | Pegel max ±75 % |
|---|---|---|---|---|---|---|---|
| Equal-Power | 1,8° / 3,5° | 2,6° / 14,3° | 0,988 | 12,6 dB | 3,6° / 34,1° | 0,984 | 18,1 dB |
| 2D-VBAP | 2,3° / 4,6° | 2,9° / 15,4° | 0,989 | 12,6 dB | 3,7° / 34,1° | 0,986 | 18,1 dB |
| DBAP | 2,5° / 5,3° | 5,1° / 17,8° | 0,864 | 12,3 dB | 9,5° / 36,4° | 0,758 | 17,7 dB |
| Ambisonics 2D (3. Ordnung, max-rE) | 2,8° / 4,4° | 7,3° / 21,6° | 0,905 | 10,2 dB | 12,2° / 48,9° | 0,860 | 15,1 dB |

Gegenprobe (außermittig ±50 %, Fehler Ø/max): 8×8 m/12 Sat. Equal-Power 3,1°/14,3°, VBAP 3,6°/17,5°, DBAP 6,4°/18,8°; 16×16 m/32 Sat. Equal-Power 0,9°/4,6°, VBAP 1,2°/5,7°, DBAP 2,4°/8,3°. Zentrum-Pegelschwankung 3,0 dB (16/32 Sat.) bzw. 1,0 dB (12 Sat.) für alle Verfahren: Folge der Eck-Lautsprecher in größerem Abstand, die Paar-Gesetze sind je Paar exakt energienormiert.

Befund: Equal-Power und 2D-VBAP liegen innerhalb von ≈ 0,5° (VBAP ist exakt für den Velocity-Vektor am Hörplatz, die Energievektor-Bewertung bevorzugt minimal die Azimut-Interpolation); beide Paar-Verfahren halten rE ≈ 0,99. DBAP verteilt auf alle Lautsprecher, verliert außermittig deutlich an Richtungsschärfe (rE 0,76–0,86) und verdoppelt den mittleren Fehler. Die großen Maxima (14–36°) entstehen bei allen Verfahren an Plätzen nahe einer Wand für Quellen auf der gegenüberliegenden Seite – Geometrie, nicht Gesetz. **Empfehlung:** Default bleibt `equal-power` (die Zahlen sprechen nicht klar für einen Wechsel); `vbap2d` ist wählbar und für korrigierte, unregelmäßige Positionen das physikalisch exakte Verfahren; DBAP nicht als Default einführen. DBAP und Ambisonics 2D sind seit 2026-12-29 ebenfalls wählbar (SP-P2-02, `PlanPanner.gainsInto`): für Flächen und umhüllende Klänge, nicht für punktgenaue Ortung; Ambisonics schwankt außermittig am wenigsten im Pegel. In der Demo-Bahn rechnen beide je Block (Rampe dazwischen), die Paar-Verfahren je Sample. Hörtest und Messung im Raum stehen aus.

#### Measurement gate (future separate AudioWorklet/script)
1. User explicitly selects the correct output interface; enumerate and validate discrete output channel capacity, sample rate, permissions, exclusive-use constraints, and channel map.
2. Explicit user start + low-volume warning. Never autoplay, never output high-level test tones.
3. Confirm each speaker individually at e.g. -30 dBFS and 350 ms, with fade in/out, silence between, channel identity confirmation, cancel/stop, clipping and mute checks. Probe schedule is generated, playback **not implemented**.
4. Require supported measurement microphone/input, permission and loopback/latency calibration; ordinary browser mic input cannot guarantee calibrated SPL or absolute delay.
5. Estimate measured impulse responses, arrival times, relative polarity, level, spectral response and noise floor with confidence/quality checks. Reject unreliable readings.
6. Produce **session-only**, reversible calibration proposals; compare before/after, require confirmation. EQ, delay and gain should be bounded and applied outside the RT hot path. Never write over permanent presets automatically.
7. On device disconnect/reconnect, channel mismatch, xruns or measurement failure: abort calibration and preserve original routing and stereo mix.

#### Non-negotiable release gates
- Real 12/16/24/32 discrete-channel hardware and browser/OS capabilities verified.
- No output channel collision, no stereo DJ changes, no unexpected gain increases.
- Geometry and pan tests passing; measured multi-speaker impulse responses verified in actual rooms.
- No claim of perfect acoustic response from geometry alone.

#### Implementierungsinventar (aus spatialMONK_MASTER_TODO_V4 §7, 2026-11-09)

- `src/core/spatial/v2/clubPlanner.ts`: rectangular 12/16/24/32 planner, fixed L/R, theoretical delays and adjacent panning.
- `src/components/spatial/SpatialRoomEditor.tsx`: unified rectangular room editor and static preview, **not a live PCM visualizer**; planning in `src/core/spatial/v2/roomSetup.ts`.
- `src/core/spatial/v2/virtualInterface.ts`: pure PCM block metering (offline/tests); the worklet path uses `postRouterMeter.ts`.
- `src/core/spatial/v2/outputAdapter.ts`: adapter contract, virtual test prototype and `deviceMap` router; USB and network implementations not present.
- `src/core/spatial/v2/virtualSpatialOutput.ts`: internal default `VirtualSpatialOutput` in the monitor worklet (satellite + sub frames, mute/solo gate, `deviceMap` routing, preallocated tap ring). Virtual only – no hardware output.
- `src/audio/spatial/monkInterface.ts`: consumer of `VirtualSpatialOutput` for the external virtual sound card „MONK Interface“ (repo virtual-spatialMONK, loopback WebSocket `127.0.0.1:47040`, satellites only, no subs). Listed as a sound card in Settings („Ausgabe (Soundkarte)“) while the program answers on the same Linux computer (`audioDeviceManager.selectOutput`). Selecting it runs the user's private spatial monitor even with spatialMONK off (all sources then centred, i.e. on the front speaker) and replaces the live view's meter values with the device's measured peak/RMS; the audible browser output device stays unchanged. Private per browser, default off; no hardware output.
- `scripts/spatial-virtual-32.sh`: safety-gated experimental script; **does not currently start 32-channel native PipeWire node**.
- `docs/architecture/spatialMONK_REFERENCE_HARDWARE_VIRTUAL_MEASUREMENT.md` and `docs/architecture/spatialMONK_OUTPUT_TRANSPORT_CONTRACT.md`: design notes.
- `tests/spatialClubPlanner.test.ts`, `tests/spatialVirtualInterface.test.ts`, `tests/spatialOutputAdapter.test.ts`: committed tests; execution unverified.

---

## Quellen dieser Zusammenführung (gelöscht, Historie in git)

`docs/SERVER_FLEET.md`, `docs/AI_FLEET_STARTPLAN.md`, `docs/INFRA_KONSTITUTION.md`, `docs/ENV_MATRIX.md`,
`docs/architecture/spatialMONK_ARCHITEKTURPLAN_SSOT_2026-11-09.md`, `docs/architecture/spatialMONK_CLUB_SETUP_SSOT_V3.md`,
`docs/architecture/spatialMONK_MASTER_TODO_V4.md` (Inventar), `MASTERTODOENDE.json` (Architekturentscheidungen, Gates, Budget),
`vasttodo.md` (DoD, Leitplanken), `podliste.md` und `docs/AI_FLEET_6X48_PLAN.md` (beide überholt: „acht A40“, verwiesen auf eine
nicht mehr vorhandene RUNPOD_FLEET_SSOT; gültig ist `deploy/gpu/pod-fleet.json`).
