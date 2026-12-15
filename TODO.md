# TODO · audioMONASTRY

**Die einzige To-do-Liste des Projekts (Abschluss-SSOT-TODO).** Stand: 2026-12-13, geprüft gegen `main` @ `d9e5de0`.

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

- [ ] **[A] Impressum: `LEGAL_*` auf den live erreichbaren Instanzen setzen** (§ 5 DDG). Werte liegen seit 2026-12-13 in den Umgebungsvariablen der Cloud-Umgebung (Name, Straße, Ort, Land, E-Mail; via `scripts/sync-env-values.mjs` in die Knoten-`.env`); beim nächsten Deploy mitnehmen. Hinweis für den Betreiber: beim Namen ist ein ausgeschriebener Vorname rechtlich sicherer als Initialen. Der Server meldet fehlende Angaben beim Start in Production. Prüfung: `curl https://<domain>/impressum | grep -c "noch unvollständig"` muss 0 ergeben.

## 2. Plugins und Verdrahtung (UI → Engine → Session)

### 2.1 mixerMONK (`src/components/mixer/MixerDesk.tsx`)
- [ ] **[A] Send je Kanal – lokaler Monitor:** Stand 2026-12-14 umgesetzt: `V2MonitorGraph.fxSendReturn` (`src/core/audio/nodes/fxSendReturnNode.ts`) = Backend-Struktur – Post-Pan-Send je Kanal `min(1, deskSend·fxMacroWet(Makro 2))` mit 5-ms-Rampe → FX-Bus → `EffectNode` (Parameter/Klemmung `EFFECT_SEND_PARAMS`, gemeinsam mit `server/backendMainProcessors.ts`) → Return `(F(Bus)−Bus)·effectWet` in die Main-Summe; Cue ohne Send; effectMONK aus = kein Return (bitgleich). Nachrichten `channel-send`/`send-macro`/`send-effect` über `V2LiveSink → v2SinkProcessor → V2SinkEngine`; `setChannelSend` (MixerDesk) speist sie, Makro 2 und effectMONK-Spiegel (`mirrorFx`) treiben nicht mehr den Master-Insert `masterFx` (der bleibt nur für Makro 3 Build-up, wie Backend `buildFx`). Test `tests/v2MonitorFxSend.test.ts`. Stand 2026-12-14 (Sendezustand): `send-effect` folgt dem Session-Stand wie der Backend-Main – `src/core/audio/monitorSendState.ts` (`mainProcessorActive` gemeinsam mit `mainProcessorSnapshot`; aktiv nur PRO+Halter oder AUTO_AI mit gültiger Delegation, OFF nie; Parameter aus `effect.backendMain`), Hook `useMonitorSendEffect` (App), der lokale Worklet-Spiegel `mirrorFx` treibt den Send nicht mehr. Backend-`sendEffect` je Quelle ist lokal angebunden (`mixer.backendMain.sources[id].sendEffect` → Kanal über `SOURCE_CHANNEL_NUMBERS`, send = min(1, sendEffect + deskSend·Makro 2)). Stand 2026-12-14 (Betreiber: PA/Backend-Main ist Referenz): Monitor-Pan nutzt das Backend-Gesetz (linear, Mitte = 1) über die gemeinsame Funktion `src/core/mixer/panLaw.ts` (`StereoPanNode` Modus `balance` nur im `V2MonitorGraph`; Backend bitgleich); FX LOCK friert Makro 2/3 im Monitor über denselben Riegel `MacroLatch` (`macroCurves.ts`, Backend + `MixerDesk`) ein; Parität Pan Mitte/links/rechts und FX LOCK direkt in `tests/v2MonitorFxSend.test.ts`. Folge: Monitor bei Pan-Mitte +3 dB lauter als vorher (gewollt). Watchdog prüft vor dem Pan (unberührt), Mastering-Limiter fängt den Mehrpegel; Testgrenzen in `v2SinkChannel5Mix`/`eqCompareLevelMatch` um √2 bzw. Eingangspegel angepasst, keine Gate-Schwellen geändert. Offen: im Browser abhören (Headroom/Limiter-Eingriff bei vollen Kanälen).
- [ ] **[A/B] Sechs Pad-Regler je Deck** (`src/components/mixer/DeckControllers.tsx`, `s.knobs[i]`): nur Zustand. Ziel festlegen (Pad-FX? Sampler-Parameter?) und anbinden oder entfernen. *Prüfung 12-13: Regler 1 → Kanal-Filter (unverbunden, s. o.), Regler 2 → seit 2026-12-14 Deck-Rate (E2, wie Tempo-Fader), Regler 3–6 nur Zustand; Betreiberentscheidung 9.8 weiter offen.*

### 2.2 Plugin-Zustand in der Session (Regel AGENTS.md 2.2: Einstellungen leben in der Session)

### 2.3 Weitere Plugin-Verträge (aus den Plugin-Audits)
- [ ] **[A] spatialMONK: Position in der Kette eindeutig machen.** Vertrag sagt Kanal-Insert (vor der Summe), `signalChain.ts` stuft ihn als Verarbeitung nach der Summe ein, der Router als „nur UI“. Eine Position festlegen und `src/plugins/signalChain.ts`, `pluginRouter.ts`, `adapters/spatialAdapter.ts` angleichen. *Prüfung 12-13: `src/core/pluginAudioRouter.ts` führt spatial jetzt als `channel`, aber mit `isolation: 'send'` – widerspricht „Kanal-Insert“; `signalChain.ts` unverändert. Offen.*
- [ ] **[A] masterMONK: Lautheitsziel im Live-Pfad prüfen.** Stand 2026-12-14 im Adapter umgesetzt (`MasterPluginAdapter.ts`): Ceiling hält True-Peak (4×-Polyphasen-FIR `core/dsp/truePeak.ts` nur im Detektorpfad, FIR-Verzögerung im bestehenden Lookahead, gemeldete Latenz unverändert 240 @48 kHz / 480 @96 kHz); `target_loudness` mit K-bewerteter Messung (`core/dsp/kWeighting.ts`, gemeinsam mit `V2Meters`; Momentary/Short-term/Integrated mit Gating) und Make-up vor dem Limiter nur als Opt-in `loudness_follow` (Rack-Schalter „Lautheit angleichen“, Vorgabe aus; Short-term-geführt, ±12 dB, 2 dB/s Rampe; aus = bitgleich bis auf True-Peak). Rack (`pushMasterLimiterParams`) und Bounce (`masterBounceSnapshot`) übergeben `target_loudness` und `loudness_follow`; Tests `tests/masterPluginAdapter.test.ts`, `tests/pluginChainBounceSettings.test.ts`. Offen: Die UI-Adapter-Instanz wird heute nur vom Rack beschrieben (nicht Backend-Main/Monitor); Kanalgewichte für Surround (BS.1770 G_i) fehlen; Rampengeschwindigkeit/Führungsgröße (Short-term) abhören.

### 2.4 EQ (12-Band-SSOT vom 2026-12-02, Monitor-Regel vom 2026-12-02)

**Regel (Betreiber 2026-12-02, steht in SSOT.md Kapitel 2):** Der lokale Monitor hat keinen eigenen EQ. Hört ein Nutzer nur seinen Monitor-/Cue-Anteil, kommt der Klang ohne EQ. Ist Main im Monitor mit drin, wirkt auf diesen Anteil der Haupt-EQ (dieselben 12 SSOT-Bänder wie Backend-Main/PA). Stand 2026-12-13: A1–A3 erledigt – `V2MonitorGraph.masterEq` ist ein 12-Band-`ParametricEqNode` mit den SSOT-Specs (IDs `b0`…`b11` wie Backend), Nachricht `master-eq-bands` (`V2LiveSink → v2SinkProcessor → V2SinkEngine → V2MonitorGraph`, Prüfung `sanitizeEqBandGains` in `shared/eqBands.ts`, Wiedereinspielen in `syncMasterChain`), flache Bänder werden übersprungen, Cue-Weg ohne EQ getestet (`tests/v2MonitorMasterEq.test.ts`). Stand 2026-12-14: A4 und A6 erledigt – Low/Mid/High-Altpfad entfernt (`setEqBand(index, gain)` auf SSOT-Index, `masterMeHighpass` → Band 0); `EqPluginAdapter` rechnet die 12-Band-Kette aus `shared/eqMath.ts`, der Bounce bekommt die eqMONK-Session-Settings (`eqBounceSnapshot`).

**Paket A – Haupt-EQ im Main-Anteil des Monitors** (nachgebaut aus dem nie gepushten Zweig `fix/eqmonk-live-bands` vom 2026-11-16, angepasst an 12 Bänder)
- Abnahme Paket A: Monitor nur Cue → kein EQ hörbar/messbar; Monitor mit Main → identischer Frequenzgang wie PA; `audit:rt`, `audio:gate`, Golden-Tests grün.

**Paket B – gemeinsame EQ-Mathematik** (nachgebaut aus dem nie gepushten Zweig `feat/eq-math-headroom`: `eqMath.ts` mit 17 Tests)
- Stand 2026-12-13: `shared/eqMath.ts` (RBJ für 8 Typen, Kette, Klemmen, `isStableBiquad`, `recommendPreamp`) mit `tests/eqMath.test.ts` (20 Tests) ist da; `eqProcessor` rechnet seine Koeffizienten damit (bitgleich, Test `tests/eqProcessorStereo.test.ts`) und hält den Zustand je Kanal (A7 erledigt). Offen: Verwerfen instabiler Sätze vor dem Senden an Worklet/Backend mit `isStableBiquad` anschließen. Stand 2026-12-14: B3/B4 erledigt – Vorpegel `preampDb` (Session-Settings, Grenzen `EQ_PREAMP_*`/`sanitizeEqPreampDb` in `shared/eqBands.ts`) läuft über `updateToneShiftEQ` → `master-eq-bands` → `ParametricEqNode.setPreampDb` sowie `EqPluginAdapter`-Parameter `preamp` (Bounce); das EQ-Terminal zeigt die `recommendPreamp`-Empfehlung (+0,5 dB Reserve) mit „übernehmen“ (nur Halter) und zeichnet seine Kurve mit `shared/eqMath.ts` (`src/components/eqTerminalCurve.ts`, Test `tests/eqPreampAndCurve.test.ts`). Stand 2026-12-14: A5 und B7 Rest erledigt – `computeBiquadCoefficients` (`ParametricEqNode`) rechnet mit `shared/eqMath.ts` (Klemmen 20 Hz/0,999·Nyquist, Q 0,1–18, Shelf-Steilheit `clampShelfSlope`; 0-dB-Bypass unverändert), Backend-Main-EQ übernimmt `preampDb`; Parität Monitor 48 kHz / Backend 96 kHz vs. eqMath ≤ 0,1 dB in `tests/eqMonitorBackendParity.test.ts`.
- [ ] **[B] B6 Mastering-Presets abhören,** sobald alle 12 Bänder wirken; außerdem entscheiden, ob Presets eigene Frequenzen behalten (dann mitschicken) oder auf SSOT-Frequenzen festgelegt werden (Abschnitt 9).

**Paket C – EQ-Ausbau** (aus dem Abgleich mit Pro-Q, Ozone, Oxford, nach A und B)
- Stand 2026-12-14: C1 erledigt – EQ-Terminal „LVL“ (pegelgleicher A/B: B wird per LUFS-S des V2-Sinks auf A gezogen, ±12 dB, `src/components/eqCompare.ts`) und „Δ“ (Delta-Solo nass − trocken); nur Halter, nur lokaler Monitor über eigene Nachricht `master-eq-compare` → `ParametricEqNode.setCompare` (eigener Vergleichs-Pegel hinter der Kette, nicht `preampDb`, nicht in Settings/`syncMasterChain`/Backend-Main; Vergleichsende setzt 0 dB/aus). Test `tests/eqCompareLevelMatch.test.ts`. Nicht im Browser mit Hörvergleich abgenommen.
- [ ] **[A] C2 Filtertypen – Rest:** Oberfläche nicht im Browser abgenommen. Stand 2026-12-14: A/B-Slots parken Typ/Steilheit je Band mit Gains/Q in der Session (nur Halter; `swapEqAbSlots`/`eqAbTypes`/`eqAbSlopes` in `src/components/eqCompare.ts`, Test `tests/eqAbSlotShapes.test.ts`). Per-Quelle-Low/Mid/High-Stufe `eq` in `backendMainProcessors.ts` samt Reglern/Quellwahl in `BackendMainProcessorControls` entfernt (war ein Rest ohne 12-Band-Funktion; eqMONK wirkt nur als Haupt-EQ auf der Summe, Grep-Test in `tests/eqBandsSsot.test.ts`). Stand 2026-12-14: Backend-Main-EQ wird aus den serverseitigen eqMONK-Session-Settings gespeist (`gains/qs/types/slopes/preampDb/power` → `mainProcessorSnapshot` → `eq.parameters.main`, Güte je Band per `ParametricEqNode.setBandQ`); Schreibrecht nur Halter oder gültige R5-Delegation (bestehendes `setPluginSettings`), eqMONK OFF/Power aus = bit-gleicher Bypass. Vorrang: eqMONK ist der einzige Haupt-EQ; masterMONK behält nur Gain/Limiter, seine Kopie `backendMain.bands/types/slopes/preampDb` samt Reglern und Sprachbefehl `master shift_gain` ist entfernt („Master EQ“ → eqMONK). Test `tests/backendMainEqFromEqMonk.test.ts`. Typen Notch/Bandpass/Allpass/Tilt/Shelves/Glocke/Cuts und Cut-Steilheit 12/24/36/48 dB/Okt. in `shared/eqMath.ts`, Live-Knoten, Worklet, Backend-EQ und Bounce-Adapter; Standard bit-gleich (`tests/eqFilterTypesSlopes.test.ts`).
- Stand 2026-12-14: C6 erledigt – Sicherheitsstart beim Laden fremder Kurven (EQ-Terminal „Import“, JSON mit 12 Gains): `eqSafeStartDb` (`shared/eqMath.ts`, Spitze > +6 dB oder Leistungsmittel-Anstieg > 3 dB, jeweils inkl. Vorpegel) setzt `safeStartDb` (≤ 0, `sanitizeEqSafeStartDb`) in die eqMONK-Session-Settings (nur Halter/gültige Delegation); wirksamer Vorpegel `eqEffectivePreampDb` (geklemmt −24…0 dB) gilt identisch im Backend-Main und Monitor, gerampt im `ParametricEqNode`. Hinweis „Sicherheitsstart: −x dB, bitte bestätigen“, „bestätigen“ nur Halter. Eingebaute Presets/eigener Stand ohne Sicherheitsstart. Test `tests/eqSafeStart.test.ts`. Nicht im Browser abgenommen; Messungs-Import außer JSON-Datei gibt es noch nicht.
- Stand 2026-12-14: C5 erledigt – Messung (`tests/eqPrecisionC5.test.ts`, Q 18 bei 20/30/40 Hz, ±12 dB, HP 48 dB/Okt., Shelf; 48/96 kHz; Worklet, `ParametricEqNode`, Backend-Main): Fehler gegen Float64-Referenz −150,7 bis −174 dBFS (nur Float32-Ein-/Ausgang), Frequenzgang ≤ 1,5·10⁻⁵ dB, keine Drift über 8 s. Koeffizienten/Zustand waren überall schon Float64; ein Float32-Zustand läge bei −10 bis −75 dBFS. Behoben: Worklet hielt Gain/Frequenz/Güte/Rampen als `Float32Array` (jetzt Float64) und klemmte abweichend (10 Hz–22 kHz, Q ≤ 12, ohne Shelf-Steilheitsgrenze → NaN-Koeffizienten möglich); jetzt dieselben Klemmen wie Monitor/Backend (`shared/eqMath.ts`).
- Stand 2026-12-14: C7 erledigt – `tests/eqMeasurementChainC7.test.ts`: volle 12-Band-Kette (Preset; ±23 dB abwechselnd Q 18; Cuts 48 dB/Okt. + Shelves + Glocke Q 18) als PCM24-Beitrag über `BackendMainMixer` mit aktivem masterMONK-Limiter bei 48/96 kHz, empfohlener Vorpegel: Pegel je Messton ≤ 0,1 dB gegen `shared/eqMath.ts`, Limiter-Gain-Reduktion 0 dB, `clippedSamples`/`waveform.clipped` 0. CPU-Aussetzer bleiben bei `audio:gate`/`audit:rt` (unverändert, nicht neu ausgeführt).
- Stand 2026-12-14: C4 gemessen (`tests/eqCrampingC4.test.ts`, gegen analogen RBJ-Prototyp 20 Hz–20 kHz): RBJ weicht bei 96 kHz bis 1,44 dB ab (20-kHz-Glocke; Shelves bis 12 kHz < 0,5 dB), bei 48 kHz bis 6,97 dB. Daher optionaler matched-Entwurf (Vicanek) für Glocken, ohne Oversampling/Latenz: `shared/eqMath.ts` (`EqBandParams.matched`), `ParametricEqNode.setMatchedDesign`, Backend-Main über eqMONK-Setting `design: 'matched'`, `V2MonitorGraph.setMasterEqDesign`, Worklet-Nachricht `{ design }`. Ergebnis: 96 kHz ≤ 0,07 dB, 48 kHz ≤ 1,22 dB; EQ linear, Aliasing (`aliasingMeasure.ts`) < −137 dB. Standard bleibt RBJ (bitgleich).
- [ ] **[A] C4 Rest:** matched-Entwurf in der Oberfläche schaltbar machen (eqMONK-Setting `design`, nur Halter), Monitor-Pfad (`master-eq-bands` → `setMasterEqDesign`), EQ-Terminal-Kurve und Bounce-Adapter (`EqPluginAdapter`) anschließen; entscheiden, ob matched Standard wird (ändert dann die bitgleichen Referenztests). Shelves nahe Nyquist bei 48 kHz (bis 1,9 dB) haben keinen matched-Entwurf.

### 2.5 DJ-Decks (geprüft 2026-12-02 gegen `src/components/mixer/DeckControllers.tsx`)

**Befund:** Die Decks haben keinen eigenen Abspielkopf. PLAY/PAUSE steuert den globalen Transport, CUE und Hot Cues spielen nur `triggerEvent` (Sample von vorn) statt an eine Stelle zu springen, Tempo-Fader und Jogwheel stellen die globale BPM (`setBpm(base * (1 + v * 0.08))`, Jog `setBpm(bpm * (1 + d * 0.04))`). „KEY LOCK“ (`MixerDesk.tsx:385`) sperrt die Projekt-Tonart. Loops gibt es nur als An/Aus + Pegel im dropMONK (`src/components/drop/LoopControls.tsx`). Das Deck des Halters rendert lokal und schickt sein PCM an Backend-Main; alles unten wirkt deshalb automatisch auch auf der PA.

**Stand 2026-12-13 (angeschlossen):** Der `DeckPlayer` spielt jetzt über die Sample-Stimme seines Kanals im V2-Sink (`DeckVoice`, `audioEngine.bindDeck()`): derselbe Kanalzug, derselbe Monitor, derselbe Backend-Main wie jede andere Quelle, kein zweiter Ausgangspfad. Start nur mit derselben Berechtigung wie `triggerEvent` (Main-Halter bzw. attestierte R10-Quelle). Die V2-Stimme kann dafür Start ab Offset mit Loop-Bereich, Ratenwechsel ohne Positionssprung und Loop setzen/lösen (`sample-trigger`/`sample-rate`/`sample-loop` über den Port, damit die Reihenfolge hält). `CdjSkin` bindet das Deck an den Kanal des geladenen Titels; ohne Titel bleibt das alte Transport-Verhalten. Tests: `tests/deckPlayerTransport.test.ts` (Fake-Stimme), `tests/deckV2Voice.test.ts` (Engine). **Grenzen:** Ein Kanal hat genau eine Sample-Stimme – Sequenzer-/Pad-Trigger auf demselben Kanal (`triggerEvent`) starten sie neu, und zwei Decks auf demselben Kanal teilen sie. Die Hermite-Interpolation nimmt am Loop-Rand die Nachbarn aus dem ganzen Puffer (kleiner Klick möglich). Nicht im Browser mit Hardware abgenommen.

**Paket D – Deck-Player (Grundlage für alles Weitere)**
- [ ] **[A] D1 Abspielkopf je Deck:** *(Teil seit 2026-12-13: angeschlossen über die V2-Kanalstimme, siehe Stand oben; fehlt: Abnahme im Browser, eigene Stimme je Deck statt geteilter Kanalstimme (Sequenzer-Trigger auf dem Kanal stören das Deck); seit 2026-12-14 bindet `useDeckActionEvents` (MixerDesk) das Deck unabhängig vom Skin an den Kanal und stellt Rate/Cues/Loop aus der Session her)* geladener Titel als eigener Puffer mit Position, Play/Pause und Rate je Deck (unabhängig vom globalen Transport); Ausgabe in den Kanal des Decks. Abnahme: zwei Decks laufen mit verschiedener Position, Pause an Deck 1 lässt Deck 2 weiterlaufen.
- [ ] **[A] D4 Zustand in der Session:** *(Teil: Hot Cues (Position im Titel), Pitch und seit 2026-12-13 der Cue-Punkt, seit 2026-12-13 auch der aktive Loop (`s.loop`, In/Out/an) und der Quantisier-Schalter `s.quant` (Hot Cues auf den nächsten Beat, `deckLoops.ts`) liegen in der Mixer-Session; `DeckPlayer.serialize()/deserialize()` wird nirgends benutzt; offen: Rest nur noch Abnahme im Browser beim Halterwechsel, gespeicherte Loop-Liste (mehrere Loops))* Cue-Punkt, Hot Cues, Loops, Rate je Deck in `writePluginSettings('mixer', …)`; Halterwechsel übernimmt alles.

**Paket E – Tempo-Fader und Sync** (nachgebaut aus dem nie gepushten Zweig `feat/dj-deck-tempo-keylock`: Rechenmodell `deckTempo.ts`, Rate-Durchreichung)
- [ ] **[A] E2 Tempo-Fader stellt nur die Deck-Rate** (D1), nie die globale BPM; Anzeige Deck-BPM und Prozent. *(CDJ- und seit 2026-12-14 Pad-Skin (Pitch-Regler) über denselben halter-geprüften Tempo-Handler, Anzeige Deck-BPM/Prozent in beiden; offen: Abnahme im Browser)*
- [ ] **[A] E3 SYNC** *(Teil seit 2026-12-13: CDJ-Skin nutzt `planSync` (`src/core/mixer/deckControls.ts`, getestet): Rate auf Master-BPM, geklemmt auf ±8 %; laufen Deck und Transport und liegt ein Beatgrid vor (`audioEngine.getBeatGrid`), springt das Deck auf die Taktphase des Masters (nimmt Takt 1 bei Transport 0 an). Seit 2026-12-14 auch im Pad-Skin (gemeinsamer Handler). Offen: Master-Deck-Anzeige, Abnahme im Browser mit zwei Titeln)*
- [ ] **[A] E4 Jogwheel/Nudge** *(Teil: `DeckPlayer.nudge()`, seit 2026-12-13 hörbar im CDJ-Skin; seit 2026-12-14 Scratch-Modus (SCR, Session-Feld `scratch`): Teller oben = Scratch (Rate folgt der Drehung, `scratchStart/scratchRate/scratchEnd`, rückwärts nicht möglich – Stimme klemmt auf 0,25–4), Außenring/aus = Nudge; MIDI-Ziele `deck.L|R.jogTouch|jog` über den halter-geprüften Deck-Handler, Logik `src/core/mixer/jogScratch.ts`; offen: Jogwheel im Pad-Skin (Vorlage hat keins; per MIDI), Abnahme im Browser)* verschiebt nur die Phase des eigenen Decks kurzzeitig (Rate ± wenige Prozent, danach zurück), nicht die globale BPM.
- Abnahme Paket E: Tempo an Deck 1 ändert weder Deck 2 noch den globalen Transport; SYNC bringt zwei Titel mit verschiedener BPM taktgleich; Tests für `deckTempo`.

**Paket F – Key Lock**
- [ ] **[A] F2 Rest Key Lock je Deck** *(2026-12-14: WSOLA-Time-Stretch in der V2-Deck-Stimme (`src/core/audio/live/keyLockStretcher.ts`, aufgerufen in `V2SinkEngine.renderSampleBlock`; Nachricht `sample-keylock` über `V2LiveSink.setSampleKeyLock`, DeckPlayer/`DeckVoice.setKeyLock`). Körner 2048 Samples, Hop 1024, Suche ±256 Quellsamples, Umschalten mit 256-Sample-Überblendung, Key Lock aus bzw. Rate 1 = bitgleich zum bisherigen Resampling; allokationsfrei. Derselbe V2-Kanal speist Monitor und Backend-Main (Source-Tap); der Server rendert selbst keine Decks und hat keine Deck-Rate. Latenz: keine Pufferung (liest aus der Datei voraus), daher 0 Samples im PDC (`KEY_LOCK_STRETCH_LATENCY_SAMPLES`); hörbare Position weicht durch die WSOLA-Suche um höchstens ±256 Quellsamples (≈ ±5 ms) von der angezeigten ab, im Mittel 0. `KEY_LOCK_STRETCH_AVAILABLE` = true. Test `tests/keyLockStretch.test.ts`: 440-Hz-Ton bei 0,92/1,08 innerhalb ±5 Cent, ohne Key Lock ±133 Cent wie erwartet)* offen: `audit:rt` mit Key Lock (CPU je Deck: Korrelation ≈ 64 MAC/Sample) nicht gelaufen; Klangqualität mit echter Musik (Transienten, Polyphonie) und Abnahme im Browser ungeprüft; Lizenzfrage entfällt (eigene Implementierung).

**Paket G – Loops und weitere Deck-Funktionen**
- [ ] **[A] G1 Loop In / Loop Out** *(Teil seit 2026-12-13: sample-genaue Loops in der V2-Stimme, vom DeckPlayer geführt, inkl. MIDI-Zielen; im CDJ-Skin IN/OUT/RELOOP-EXIT, Auto-Loop 1/2/4/8/16, seit 2026-12-14 Halbieren/Verdoppeln (½/×2, Anfang fest, min. 1/32 Beat, max. Titelende, MIDI-Ziele `deck.L|R.loopHalve|loopDouble` über den halter-geprüften Deck-Handler; seit 2026-12-14 laufen auch MIDI Loop In/Out/Toggle über diesen Handler in die Session, `core/mixer/deckActions.ts`) und Liste von bis zu 8 gespeicherten Loops je Deck (SAVE, Abruf, Doppelklick löscht) in der Mixer-Session (Logik `src/core/mixer/deckLoops.ts`, getestet); seit 2026-12-14 Pad-Skin mit IN/OUT/RELOOP-EXIT, Auto-Loop, ½/×2 und gespeicherten Loops; offen: Abnahme im Browser)*
- [ ] **[A] G2 Beat Jump:** *(seit 2026-12-13 Tasten ±1/4/16 im CDJ-Skin mit Titel-BPM; seit 2026-12-14 MIDI-Ziele `deck.L|R.beatJumpBack|Fwd1|4|16` zusätzlich zum Regler −1/−½/+½/+1, beide über den halter-geprüften Deck-Handler; seit 2026-12-14 auch Pad-Skin ±1/4/16; offen: Abnahme im Browser)*
- [ ] **[A] G3 Rest Slip-Mode:** *(2026-12-14: Schattenkopf im `DeckPlayer` (Kontrollseite, Audio-Uhr, Deck-Rate inkl. Ratenwechsel/Key Lock) für Hot Cue halten (CDJ-Skin, Pointer halten), Loop (Exit springt an den Schatten) und Scratch-Klammer `scratchStart/End`; Session-Feld `slip` je Deckseite (nur Halter schreibt), SLIP-Taste, MIDI-Ziel `deck.L|R.slip`, Schattenanzeige ↳m:ss unter ZEIT; Test `tests/deckPlayerSlip.test.ts`)* Seit 2026-12-14 Jog-Scratch mit Slip-Klammer (Schatten läuft mit der Vor-Scratch-Rate) und Hot Cue Drücken/Loslassen über MIDI (Note-Off), Tastatur (keyup) und Pad-Skin; Tests `tests/deckJogScratch.test.ts`, `tests/deckActionEvents.test.tsx`, `tests/shortcutsHotCueRelease.test.tsx`. Offen: Abnahme im Browser/mit echtem Controller.
- [ ] **[A] G4 MIDI-Learn** *(Teil: Ziele `deck.L|R.*` im Dispatcher `useMappingApply.ts`, Grenzfälle am 2026-12-13 behoben; seit 2026-12-14 gehen Loop, Hot Cues, CUE (drücken/loslassen), Beat Jump, Quantisieren (`deck.L|R.quantize`) und Tempo über das Deck-Ereignis an die halter-geprüften Handler des CDJ-Skins (`core/mixer/deckActions.ts`) und landen in der Mixer-Session; seit 2026-12-14 auch Play/Pause und Key Lock (Session-Feld `keyLock` je Deckseite, wird im Player hergestellt); der Listener liegt im immer gemounteten MixerDesk (`useDeckActionEvents`), MIDI wirkt also auch bei Pad-/Bibliotheks-Skin oder ausgeblendetem Controller – ohne vorher im CDJ-Skin gebundenes Deck bleiben Loop/Beat Jump wie die Tasten wirkungslos; `MidiLearn.tsx` war nie eingebunden und wurde gelöscht (vorhandenes MIDI-Learn-Panel nutzen); der frühere `tests/MidiLearn.test.ts` prüfte nur Konstanten ohne Import aus `src/` und wurde ersetzt)* für Deck-Play/Cue, Hot Cues, Tempo, Loop, Beat Jump, Key Lock (vorhandenes MIDI-Learn-Panel).
- [ ] **[A] G5 Analyse einmal rechnen und speichern:** *(Prüfung 12-13: weiterhin keine Speicherung in Supabase; `analyzeMusic()` gab es schon vorher)* BPM, Beatgrid (je Beat ein Zeitstempel), Tonart, Wellenform beim Upload rechnen und in Supabase zum Sample ablegen, damit alle vier dieselben Werte sehen (per Suche keine solche Speicherung gefunden).
- [ ] **[A] G6 Rest Hintergrundanalyse:** *(2026-12-14: `analyzeMusic` läuft über `throttleAnalysis()` (`src/utils/analysisThrottle.ts`): Analyse als Generator in Stücken, Event-Loop-Freigabe (requestIdleCallback/setTimeout), volle Pause bei Transport-Wiedergabe (`audioEngine`) und recordMONK-Aufnahme; Ergebnis identisch zum ungedrosselten Lauf, Test `tests/analysisThrottle.test.ts`)* offen: Dekodierung (`decodeAudioData`) und Mono-Mischung `toMonoMono` laufen noch an einem Stück; voiceMONK-/Sampler-Aufnahmen melden sich nicht als Aufnahme.
- [ ] **[A] G7 Rest Zwei-Geräte-Warnung:** *(2026-12-14: `MonitorSinkWarning` im Bereich „Dein Monitor“ (App.tsx) eingebunden, Main = App-Context mit gewähltem Ausgabegerät)* offen: Cue hat heute keinen eigenen sinkId, daher kann die Taktdrift-Warnung noch nicht auftreten; sobald Cue (oder der lokale spatial-Kopfhörer `LocalHeadphoneDevice`) ein eigenes Gerät nutzt, diesen Sink als `cueSink` übergeben.

**Aus der Prüfung 2026-12-13**
- `MidiLearn.tsx`, `KeyDisplay.tsx` und der Schein-Benchmark `tests/timeStretchBenchmark.ts` wurden am 2026-12-13 gelöscht (`check:deadfiles`); bei Bedarf aus git (`1f226e6`) zurückholen. `AudioSinkWarning`/`throttleAnalysis` sind seit 2026-12-14 eingebunden (G6/G7).

### 2.6 DAW-Grundfunktionen (geprüft 2026-12-02)

**Paket H – Undo/Redo**
- [ ] **[A] H1–H4 Rest** *(Stand 2026-12-13: Server-Verlauf je Plugin in `server/pluginUndoHistory.ts` (flüchtig, Tiefe 100, Zusammenfassung 600 ms), Handler `plugin-undo`/`plugin-redo` in `server/realtime.ts` (Halter oder gültige Delegation, Halterwechsel behält den Verlauf, Ergebnis als Settings-Update an alle), Rack-Kopf zeigt Anzahl/nächsten Schritt; Socket.IO-Tests `tests/pluginUndo.integration.test.ts`)* *(Stand 2026-12-14: (2) spatial-Undo läuft über den gemeinsamen Server-Verlauf – UNDO/REDO in `SpatialScene` senden `plugin-undo`/`plugin-redo`, das Terminal folgt dem Ergebnis über `useLivePluginSettings` mit Engine-Abgleich (Cluster/Legacy-Positionen); der lokale Snapshot (`spatialmonk-scene-snapshot`, SNAP) ist entfernt. (3) `src/core/undoRedo.ts` samt Test entfernt; übernommen wurde nur die Idee „Ziehen = ein Schritt“. (4) `endParameterDrag` existierte nur in dieser toten Bibliothek; neu: Gesten-Meldung `plugin-undo-gesture` (begin/end, nur Halter/gültige Delegation) – alles zwischen Zeigerdruck und Loslassen im Plugin-Fenster (`RackRow`) wird genau EIN Schritt, auch mit Pausen > 600 ms, getrennt vom vorigen; letzter Wert wird vor dem Ende gesendet; Geste verfällt nach 30 s ohne Schreiben; KI-Schritte bleiben eigene Schritte (Tests `tests/pluginUndoGesture.test.ts`, `tests/pluginUndo.integration.test.ts`). (1) live jetzt zusätzlich: drumsampler (`DrumMachineTerminal`: Kit an die Engine, Muster, Step-Samples) und syntisampler › sampler (`SamplerTerminal`: Steps, Step-Pitch, Quantize, Bank, Pad-Regler über `applyPadsTuning`; Pad-Klänge bleiben), ohne Echo-Schreiben (Tests `tests/livePluginSettingsDrumSampler.test.tsx`, `tests/samplerPadsLiveTuning.test.ts`))* Offen: (1) noch nur beim Öffnen: syntisampler › MPC und › Synth (Abschnitte mit Engine-/Voice-Zustand), instru (Instrument-Laden im Backend), dsp in DSPTerminal (Autoparameter/Engine), MasteringOverlay, Piano-Roll, BackendMainProcessorControls – je eigener Umbau mit Engine-Abgleich nötig; drumsampler: Swing/Flam/Roll/Bank/Steps sind kein Session-Stand. (2) Gesten nur im Rack-Plugin-Fenster (Zeiger); Tastatur-/MIDI-Reglerbewegungen fassen weiter über das 600-ms-Fenster zusammen; SpatialRack (eigenes Rack-Modul) hat keine eigenen Undo-Knöpfe, nutzt die Rack-Kopf-Steuerung.

**Paket I – Metronom, Taktart, Tempo-Map**
- [ ] **[A] I1 Metronom** *(Teil: `V2Metronome` im v2SinkProcessor aus der Transport-Uhr, sample-genau, um Main-Latenz verzögert, nur im lokalen Monitor-Ausgang; Schalter + Lautstärke unter „Dein Monitor“, nur Arbeitsspeicher)* *(Teil: Klickstufen Eins/Schlag/Unterteilung; 6/8 klickt die punktierten Viertel, übrige Achtel leise; 7/8 jede Achtel als Schlag – Betreiber: „was mehr Sinn macht“)* *(Teil: Nicht-Halter folgen nur lesend der gemeinsamen Taktphase – Halter-Anker in Serverzeit im Session-Plugin-Stand `mixer`/`clock`, Extrapolation mit der vorhandenen Clock-Offset-Schätzung, Folgemodus `follow-transport` im v2SinkProcessor ohne Pattern-Auslösung; `src/core/audio/live/sharedTransportClock.ts`)* *(Teil: Folger-Klick um die Ausspielverzögerung des tatsächlich gehörten Main-Pfads verschoben – Backend-Main: gemessen (Ausspielzeit − `serverMs`) sonst konfigurierter Vorlauf 1 s; privater WebRTC-Main-Monitor: gemessen aus getStats (Jitterpuffer-Delta + RTT/2) sonst 0 ms „nicht angeglichen“; ohne Main-Empfang 0 ms; geglättet, je Messung ≤ 20 ms; Anzeige unter „Dein Monitor“; Halter unverändert; `src/core/audio/live/followClickAlign.ts`)* *(Teil: Server stempelt jedes Backend-Main-Paket mit `serverMs` = Wanduhr-Anker des Mixer-Worker (Frame 0, Date.now-Basis wie clock-pong) + `startFrame`/Rate, optionales JSON-Feld, abwärtskompatibel; `backendMainFrameServerMs`, `tests/backendMainServerMs.test.ts`)* offen: Anker einmalig beim Worker-Start, Drift Date.now↔hrtime über lange Sessions ungeprüft; WebRTC-Messung ohne Sender-Erfassungs-/Encoder- und Geräteausgabelatenz, Bezug Halter-Anker → Halter-Capture ungeprüft; Genauigkeit hängt an der 15-s-Offsetmessung; kein Loopback.
- [ ] **[A] I2 Count-in** *(Teil: `V2Metronome.armCountIn` im v2SinkProcessor aus der Transport-Uhr, ab der nächsten Eins Schläge/Takt × N Klicks nur im lokalen Monitor (auch bei Metronom aus), Aufnahmestart als Audio-Thread-Meldung auf der Eins danach (`src/core/audio/live/countIn.ts`, `src/components/am/CountIn.tsx`); Einstellung `countInBars` 0/1/2 im Session-Plugin-Stand, sichtbarer Zähler, Abbruch per Stopp; verdrahtet in recordMONK und voiceMONK (VOICE→MIDI))* offen: instruMONK hat keinen Aufnahmepfad; recordMONK: Recorder läuft mit Vorzähler schon vorher und der Take wird nach dem Stopp auf den gemeldeten Frame der Eins gekürzt (`countInTrimFrames`, `src/core/capture/retroTake.ts`; Ergebnis 32-Bit-Float-WAV). Restfehler: Startframe ist `currentTime` beim `MediaRecorder.start()` im Main-Thread, nicht der erste aufgenommene Frame (unbekannter Versatz von einigen Render-Quanten bis zur Ausgabelatenz, ungemessen), der Eins-Frame enthält den PDC-Lookahead, Opus-Encoder-Vorlauf ist nicht kompensiert; voiceMONK startet weiter auf der Meldung; bei Nicht-Haltern nur, solange der Halter-Transport läuft (Folgemodus, s. I1).
- [ ] **[A] I3 Taktart je Projekt** *(Teil: `desk.timeSig` im mixerMONK-Stand, Wahl neben der Tonart, Metronom und „TAKT“/Position im mastergraphMONK folgen)* offen: SYNC „nächster Takt“ (`src/core/mixer/deckTempo.ts`), Quantisierung, Automation, Export und `DropContextAnalyzer` rechnen weiter mit 4/4.
- [ ] **[A] J4-Rest Automations-Wiedergabe** *(Teil: Halter-/Delegations-Client wertet `automation.lanes` mit 50 Hz aus, Session-Schreiben ≤10 Hz, Touch, Lane an/aus – `src/core/automation/automationPlayback.ts`; Wiedergabe-Schreibvorgänge tragen `automatedValues` (Pfad → Wert), der Server-Capture-Ring lässt genau diese Werte weg – nur Capture-Ausschluss, keine Berechtigungswirkung; neue Lanes in musikalischer Zeit (16tel, `timeBase: 'step'`), Alt-Lanes in Sekunden mit gespeichertem `bpm` werden musikalisch ausgewertet und beim nächsten Ändern migriert (`migrateAutomation`), Alt-Lanes ohne `bpm` behalten das alte Verhalten (aktuelles Tempo); Empfänger rampen Werte aktiver Lanes über 100 ms (`receiveSmoothing.ts`, Steuertakt im Main-Thread, nichts in `process()`); live übernommen: eq, dsp (DspRack), effect (EffectRack/FX-Terminal), master (MasterRack), spatial (SpatialRack), song, sound, voice, stem, biblio, record, Backend-Main (Snapshot je Block, 5-ms-Rampen) und neu mixer (Desk), syntisampler/Synth (Cutoff/Decay/Grain), drop (Pad-Parameter), Main-Regler-Anzeige)* offen: kein Server-Tick – ohne verbundenen Halter/Delegation keine Wiedergabe; nicht live: syntisampler/Sampler, drumsampler, instru (ohne kontinuierliche Zahlenparameter) sowie die nicht gemounteten Registry-Terminals DSPTerminal/MasteringOverlay/SpatialScene; Pult-Kanalzüge (`desk.channels` ist ein Array) sind nicht automatisierbar; Backend-Main rampt nur 5 ms (Gain/Pan/Send) – DSP-Cutoff, Spatial-Pan/Breite und `sendSpatial` ohne eigene Rampe, 10-Hz-Stufen dort möglich.
- [ ] **[A] I4 Tempo-Map** auf der Timeline (Tempo- und Taktartwechsel), Master-Clock folgt ihr.
- Abnahme: Klick liegt sample-genau auf dem Beatgrid (Messung im Test), Count-in startet die Aufnahme exakt auf der Eins, Klick ist auf dem Main-Ausgang nicht messbar.

**Paket J – Aufnahme und Export**
- [ ] **[A] J1 Export ehrlich – Rest:** *(Teil: Take-Download und Bounce-Export (`BOUNCE DURCH DIE KETTE`) folgen `record.exportFormat`: 16/24 Bit (TPDF-Dither) / 32 Bit Float / FLAC über `POST /api/record/export-flac` (`encodeRecordExport`/`encodeFlacOnServer` in `src/utils/recordingDownload.ts`); Stem-Paket J5 ebenso)* Offen: Aufnahmen als WebM/Opus bleiben verlustbehaftet, ein Exportformat stellt das nicht wieder her (Aufnahmeformat im UI angezeigt); FLAC braucht den Server (kein Browser-Encoder) – fällt er aus, schlägt der Export sichtbar fehl statt still WAV zu liefern.
- [ ] **[A] J2 Punch-in/Punch-out** und **Take-Lanes** *(Teil: recordMONK – Halter setzt Taktbereich [in, out) auf dem Projekt-Taktraster, Aufnahme über den I2-Vorzähler (≥ 1 Takt = Pre-Roll vor Punch-in), Take nach dem Stopp ab der gemeldeten Eins auf genau (out − in) Takte geschnitten (`punchFrames`, `src/core/capture/takeLanes.ts`); Lanes je Bereich mit Take-ID/Bereich/Owner/Zeit und Comp-Liste pro Takt im Session-Stand `record.takeLanes`, nur der Halter schreibt; „Comp rendern“ baut einen neuen 32f-WAV-Take mit 5-ms-Equal-Power-Blenden an Wechselgrenzen, Originale bleiben, Ergebnis in Bibliothek (Server) und Lane)* offen: Taktnummern sind relativ zur Vorzähler-Eins (keine absolute Transport-Taktposition, Recorder stoppt nicht automatisch am Punch-out); gleiche Restfehler wie I2 (Startframe/PDC/Opus-Vorlauf); Comp-Rendern dekodiert Takes im Main-Thread; Comp-Grenzen nur auf ganzen Takten; Lanes-Anzeige ohne Wellenform.
- [ ] **[A] J3 Rückwirkende Aufnahme** *(Teil: `CaptureControl` im mastergraphMONK übernimmt die letzten 60 s Main + 16 Takte Eingaben; recordMONK hat „Letzte 60 s übernehmen“ (nur Halter): Ring-PCM bitgleich als 32-Bit-Float-WAV in Takes/Bibliothek, Download mit Formatwahl)* offen: Take-Lanes (J2) und MIDI in recordMONK; („letzte 60 s übernehmen“) aus dem vorhandenen Capture-Ringpuffer, Audio und MIDI.
- [ ] **[A] J5 Stem-Paket-Export – Rest:** *(Teil: kanalgetrennter, sampleguenauer Abgriff nach dem Kanalzug (`stemCaptureRing.ts`, keine Allokation im Audio-Thread); Ring nur für beim Scharfschalten aktive Kanäle (geladenes Sample oder Eingaben der letzten 4 Takte, `audioEngine.stemActiveChannels`; leer → alle acht), Zuordnung im Ringkopf; FLAC-Download je Stem über `POST /api/record/export-flac` (Bibliothek bleibt verlustfreies 24-Bit-WAV); MIDI als SMF Typ 1 (`src/utils/smfWriter.ts`: Tempo-Spur + eine Spur je Kanal aus dem Capture-Log) und Tempo-Map im JSON-Manifest; optional ein ZIP („stored“, `src/utils/storeZip.ts`, nur auf Klick); nur Halter, Download nur auf Klick)* Offen: Kanäle, die erst NACH dem Scharfschalten aktiv werden, fehlen in dieser Aufnahme (neu starten); Aktiv-Erkennung kennt keine Live-Synth-Quellen ohne Capture-Eingabe; MIDI-Noten haben feste Sechzehntel-Länge (Capture-Log ohne Note-Off) und Sequencer-Patterns ohne Live-Eingabe sind nicht enthalten; Tempo-Map nur konstant (keine Tempowechsel); stille Kanäle werden weggelassen; ZIP ohne ZIP64 (< 4 GiB).

**Paket K – Stabilität und Plattform**
- [ ] **[A] K1 Watchdog je Worklet – Rest:** NaN/Inf und Dauer-Clipping je V2-Quellkanal sind umgesetzt (`workletWatchdog.ts`, Bypass + einmalige Meldung an alle Session-Nutzer über `worklet-watchdog`). Offen: (a) Zeitbudget je Plugin – im Worklet fehlt ein brauchbarer Timer (`performance` nicht garantiert, `Date.now()` 1 ms); (b) übrige Worklets (Mastering, EQ usw.). Kanal→Plugin-Name in der Meldung und der Reset-Knopf „Wieder einschalten“ für Halter/Delegation (`watchdogNotice.ts`, Server-Ereignis `worklet-watchdog-reset`) sind umgesetzt.
- [ ] **[A] K2 Browser-Testmatrix – Rest:** Projekte, Smoke (`tests/e2e/browserMatrix.spec.ts`) und UI-Hinweis (`src/core/platform/capabilities.ts`) umgesetzt; Chromium lokal grün. Offen: Firefox-/WebKit-Lauf (`E2E_BROWSERS=all`, siehe `docs/VERIFY_MATRIX.md`) erstmals ausführen und in CI einhängen.
- [ ] **[A] K3 Tastaturkürzel – Rest:** Kern umgesetzt (`src/core/input/shortcuts.ts`, `src/hooks/useShortcuts.tsx`, „?“-Übersicht). Hot Cues/Loops wirken skin-unabhängig über den Deck-Ereignisweg (`useDeckActionEvents` im MixerDesk); verweigerte Kürzel/MIDI-Aktionen (nicht Halter) zeigen seit 2026-12-14 einen kurzen Hinweis (`ShortcutNotice`). Offen: Undo/Redo bleibt fokusgebunden je Rack-Plugin; Abnahme im Browser.

## 3. Backend-Main: der Weg eines Samples zur PA (Analyse 2026-11-19, R9-Reihenfolge Qualität > Funktion > Stabilität > Latenz)

### 3.1 Qualität
- Stand 2026-12-14: Harte Begrenzung vor dem Master erledigt – Beitragspakete mit Übersteuerung gehen als `BMA2` (PCM24 um 2 Bit = −12,04 dB verkleinert, Server schiebt zurück; `src/core/transport/backendMainProtocol.ts`, `server/backendMainMixer.ts`); Übersteuerung bis ±4,0 (+12,04 dBFS) erreicht den Master, begrenzt wird erst darüber. Pakete im Bereich ±1,0 bleiben `BMA1` und bitgleich; `BMA2`-Pakete verlieren 2 Bit Auflösung (Stufe 2⁻²¹, Rauschen ≈ −137 dBFS) nur in übersteuerten 10-ms-Paketen. Alte Sender (nur `BMA1`) bleiben gültig. perforMONK zeigt je eigener Quelle Clips (> +12 dBFS) und Headroom-Samples (`src/core/audio/backendMainClipStats.ts`, über Wiederöffnungen kumuliert). Test `tests/backendMainHeadroom.test.ts`.
- [ ] **[A] Lücken je Quelle in perforMONK zeigen** (`missingSamplesByTrack` aus `server/backendMainMixer.ts`). Die 1–2-ms-Rampen an Lückenrändern wirken seit 2026-12-13 über die Paketabdeckung (Test in `tests/backendMainMixer.test.ts`); die Fassung vom 2026-12-07 erkannte Lücken am Samplewert 0 und senkte einen Block mit Lücke um ~53 dB ab. Offen bleibt das Ausblenden vor einer Lücke, die genau an einer Blockgrenze beginnt (geht nur mit Vorlauf).

### 3.2 Funktion und Stabilität
- [ ] **[A] Berechtigung ereignisgesteuert statt je Block.** Seit 2026-12-14 fragt `publish()` (`server/backendMainTransport.ts`) je Block genau einmal je Quelle/Empfänger (Widerruf greift spätestens im nächsten Block, Test in `tests/backendMainTransport.test.ts`). Ein Widerruf während eines laufenden Blocks wird erst im nächsten Block wirksam; Umstellung auf Lock-/Delegationsereignisse bleibt offen. Der ffmpeg-je-Block-Encoder ist durch einen prozesslosen FLAC-Encoder ersetzt (`server/backendMainFlac.ts`); ein langlebiger ffmpeg-Pipe-Prozess war gemessen ungeeignet (hält ein 1024-Sample-Paket zurück → +1 Block Latenz).

### 3.3 Latenz
- [ ] **[A] Blockraster 100 ms im Main-Mixer** (`server/backendMainWorker.ts`, `frames = sampleRate / 10`), obwohl Beiträge in 10-ms-Paketen kommen. Blockgröße an die Paketgröße angleichen und messen.

### 3.4 Effizienz (Kopien im heißen Pfad)
- [ ] **[A] Browser-Hauptthread:** `backendMainPublisher.ts` sammelt Samples in JS-Zahlenarrays (`pending[channel].push`) und kopiert per `slice()`. Vorbelegte `Float32Array`-Ringe nutzen.
- [ ] **[A] Server-Mixer, Rest:** Puffer je Spur, Int32-Pfade und sortiertes Einfügen sind umgesetzt (Bitgleichheitstest `tests/backendMainMixerEquality.test.ts`). Offen: je Block neues Ausgabe-`Buffer` (wird asynchron versendet) und `segments.filter()` je Spur.

### 3.5 Architektur
- [ ] **[A/B] Zwei Mastering-Wahrheiten.** Browser-Monitor (`V2MonitorGraph.ts`, Limiter-Lookahead + DSP-Latenz) und Backend-Main (`backendMainProcessors.ts`) haben eigene Master-/Limiter-Ketten. Laut R9/R10 ist Backend-Mastering Integrationsarbeit; eine Kette als maßgeblich festlegen.
- [ ] **[A] PDC über die Netzstrecke als Kennzahl.** Es fehlt die Gesamtzahl „Plugin → Main in Samples“ je Quelle (Mandat: messen, anzeigen, ausgleichen).
- [ ] **[A] Plugin-Quellen am Backend-Main vervollständigen (R10).** mixer/effect/spatial/eq/dsp/master sind noch nicht als Bus-/Prozessor-Anbindung am Backend-Main; der Master-Test bleibt rot, solange der Masterpfad fehlt.

## 4. KI-Flotte auf Vast (8 Rollen, keine Konsolidierung – Betreiber 29.11.)

Stand je Rolle (Definition of Done D1–D6 in `SSOT.md`, Kapitel Flotte): **0 von 8 `GPU_VERIFIED` mit den aktuellen Images, 0 von 8 `PRODUCTION_READY`.** Alle acht sind `BUILD_READY`; vis ist zusätzlich nicht in der App verdrahtet.

### Phase 0 – Blocker und Ist-Aufnahme (ohne GPU-Kosten, wo möglich)
- [ ] **[B] 0.1 Neuen Vast-Schlüssel auch in GitHub eintragen:** im Secret `AUDIO_PROD_PROVIDER_ENV` den Wert `VAST_API_KEY` ersetzen und das eigene Secret `VAST_API_KEY` aktualisieren (der alte Schlüssel liefert 401). Guthaben am 2026-12-13: 14,72 $ (Ziel ≥ 10 €), 0 Instanzen.
- [ ] **[A] 0.3 Ist-Inventur read-only:** `scripts/gpu-lifecycle-preflight.py --check-r2`, `scripts/gpu-pods.py status`, `scripts/vast-fleet-plan.py --region global`. Akzeptanz: Datei mit aktuellen Angeboten, 0 Instanzen bestätigt.
- [ ] **[A] 0.4 CPU-Fallback absichern:** App-Fleet-Status meldet `degraded`, Fallback zählt nie als GPU-Erfolg; Test, der fehlschlägt, wenn `pseudo-gpu` „ready“ liefert. *(Teil erledigt 2026-12-02: Pseudo-GPU nur noch im Simulationsmodus, `tests/pseudoGpuRouting.test.ts`.)*
- [ ] **[B] 0.5 Key-Konzept:** Lifecycle-Worker mit Vast-Key statt Key auf dem App-Server. Entscheidung und Berechtigungsumfang dokumentieren.
- [ ] **[B] 0.6 Messort festlegen:** Hetzner-Messserver (`scripts/measure-from-hetzner.py`, `pod_reach_probe.py`) oder GitHub Actions. Nie aus der Sandbox messen. Dort einmal einen einzelnen `audio-brain`-Pod per TLS erreichen (ca. 0,05 €, Obergrenze 0,10 €).
- [ ] **[A] 0.7 Status je Rolle als Datei** (`deploy/gpu/fleet-status.json`: Rolle, Kriterium, Ergebnis, Datum, Beleg).
- [ ] **[B] Zugangsdaten am Messort** (GHCR-Token klassisch mit `read:packages`, R2, Vast, Pod-Token); keine Schlüssel in Chat oder Repo. Pull-Nachweis der privaten GHCR-Images auf Vast steht aus.
- [ ] **[A] Preflight grün:** Kosten ≤ Limit, Registry-Digests, Gewichts-Links; Abbruchregeln (30 min Höchstzeit, `down` bei jedem Fehler, Kostenobergrenze aus dem Preflight).
- [ ] **[A] Images neu bauen und attestieren.** Neue Dateien im Image-Kontext (u. a. `visual-src/podScene.ts`, UniverSR-Entfernung). Keine Provisionierung ohne passende Attestierung.

### Phase 1 – Einzelrollen auf echter Vast-GPU (staged)
Je Rolle mieten (`VAST_ONLY_ROLES=<rolle>`), Image ziehen, Gewichte laden, Start-Inferenz, `/ready` + `/models` von außen messen, Zeiten in `docs/COLD_START_LOG.md`, danach `down` mit bestätigten 0 Instanzen. Akzeptanz: D3 + D4 mit Datum und Beleg.
- [ ] **[A] 1. audio-brain** (+ Executor-Probe mit 50 echten Befehlen)
- [ ] **[A] 2. song**
- [ ] **[A] 3. ears** (SongFormer-Importe live bestätigen)
- [ ] **[A] 4. vis** (NVENC-Host, ≥ 29 fps bei 1080p30)
- [ ] **[A] 5. brain** (gcc, brotli, `max_num_seqs=1`; Kompilier- und OOM-Risiko)
- [ ] **[A] 6. voice** (`OfflineModeIsEnabled`-Fix, MOSS-SFX/Inductor mit gcc, Qwen3-TTS-Lader)
- [ ] **[A] 7. music** (Pull-Hänger; Hedge/Late-Hedge testen)
- [ ] **[A] 8. studio** (SonicMaster-venv, Blackwell-sm_120-Prüfung, Host-Knappheit)
- [ ] **[A] S2-U Startmodi im Server:** „AI simulation“ und „AI on“ beim Start wählbar und im Status sichtbar; Simulation ruft Vast nie auf und zählt nie als „bereit“; AI on startet nur mit gültigem Key und Guthaben.

### Phase 2 – Betriebsregeln und gemeinsamer Lauf
- [ ] **[A] 2.1 Zwei Regelsätze:** Test-Gate (hart, Kosten) und Betriebs-Gate (je Rolle eigene Frist, kein Abbruch der anderen).
- [ ] **[A] 2.2 Retry:** bei Timeout/`/ready`-Fehler destroy + Neumiete, max. 2–3 Versuche, Backoff, Fehlerdiagnose ohne Geheimnisse in Logs.
- [ ] **[A] 2.3 Health-Check alle 30–60 s:** Rolle bei Ausfall aus dem Router nehmen, Ersatz mieten, erst nach Verifikation wieder aufnehmen.
- [ ] **[B] 2.4 Hedge-Hosts** (`VAST_HEDGE_ROLES`) nach Phase-1-Daten entscheiden.
- [ ] **[A] 2.5 Gemeinsamer Acht-Rollen-Lauf** (Test-Gate): alle `/ready` + `/models` ok, echte Inferenz je Modell, Audio endlich und nicht leer, Zeiten und Kosten protokolliert, `down` bestätigt 0 Instanzen. Höchstens 28 min ab erster Buchung, unabhängiger Cleanup-Wächter.
- [ ] **[A] 2.6 Dreimal hintereinander erfolgreich.**

### Phase 3 – App-Integration und Lifecycle
- [ ] **[A] 3.1 Lifecycle-Worker/Fleet Manager** (Key dort): Start, Wake, Idle-Löschung je Rollenfrist, Aufräumen bei Timeout oder 0 € Guthaben. Heute: Autostop/Wake ohne Vast-Schlüssel auf dem App-Server (`fleetAutostop.ts`, `fleetWake.ts`) – Pods werden von der App nicht beendet (I11).
- [ ] **[A] 3.2 Dynamische Endpunkte** statt fester `VAST_POD_URL_*`; Wiederverbindung nach Neustart; `vast-promote-runtime.py` und CA-Übernahme nutzen.
- [ ] **[A] 3.3 Restore-Pfad live prüfen (I9):** `scripts/hetzner/app-from-snapshot.py` aus Snapshot 457927664; DNS durch Betreiber.
- [ ] **[A/B] 3.4 vis verdrahten (I10) oder bewusst aus dem Start nehmen** und als Tier 2 führen. Heute ruft kein App-Code die Pod-Endpunkte `/visual/*` auf; ein nicht verdrahteter Dienst darf den gemeinsamen Start nie blockieren.
- [ ] **[A] 3.5 UI-Zustände je Rolle** und „Offline“-Buttons je Funktion.
- [ ] **[A] 3.6 Routing-Schalter je Rolle** statt globalem Override.
- [ ] **[A] KI-Aufgaben ohne Runtime-Handler:** `nlu` (Brain-Endpunkt in `endpointRegistry.ts`, nirgends gesendet) und `multimodal` (erlaubt in `server/routes/aiRoutes.ts:248`). Handler bauen oder Aufgabe aus der Freigabe nehmen.
- [ ] **[A] Vorladelisten veraltet** (`endpointRegistry.ts` `GPU_ROLES[*].preload`): brain nennt `qwen3-30b-a3b-awq` (Flotte: `qwen38-27b-fp8`), ears listet Modelle ohne Pod. Aus `deploy/gpu/pod-fleet.json` ableiten.
- [ ] **[A] Fehlender Pod-Preis** blockt alle KI-Aufträge mit „… kosten Infinity €/h“ (`podStartTriggers.ts`, gewolltes fail-closed). Meldung verständlich machen („Preis für Pod X fehlt“).

### Phase 4 – Kosten und Tiering (ohne Konsolidierung)
- [ ] **[B] 4.1 Tier-Strategie:** always-on (≈ 6 €/h) oder Tiers mit Wartezeit für Tier 2.
- [ ] **[A] 4.3 Experiment studio ohne Dauerresidenz** (eigener Pod bleibt): Modellwechselzeit, SonicMaster-Isolation, Readiness-Vertrag; Pins unverändert.
- [ ] **[A] 4.5 Idle je Rolle**, Kosten je Job, VRAM-/Auslastungsmonitoring.
- [ ] **[A] 4.6 Mikro-Messung Host-RAM-Cache** (14-GB-Modell Pinned-RAM ↔ VRAM, 10 Wiederholungen). Erst danach 4.3 entscheiden.
- [ ] **[A] 4.7 `ModelManager` um RAM-Cache erweitern** (nur wenn 4.6 trägt).
- [ ] **[A] 4.8 Belegung je Plugin prüfen:** bis zu vier Nutzer gleichzeitig, jeder mit einem anderen Plugin samt Modell; Ausnahme aiMONK.

### Phase V – Visuals (vis), parallel
- [ ] **[A] V1 Messung am gebauten vis-Image:** 1080p@30 und 1440p@30 auf 4090 und A40/L40/5090 mit VRAM-Spitze, GPU-Auslastung, NVENC. Akzeptanz ≥ 29 fps bei 1080p30. Werkzeug fertig: `scripts/vis-gpu-selftest.py`. Lieferweg des Bündels über SSH oder Download-URL (Vast lehnt `onstart` > 16 KB ab); verifizierte Hosts nehmen.
- [ ] **[A] V2 Hostwahl vis:** NVENC-Prüfung und Hostwechsel bei `encoderFallback` live bestätigen.
- [ ] **[B] V3 Renderer-Ort:** Pod-Renderer (`/visual/*`) oder weiter Browser-Pipeline. Bei Pod: Übernahme des H.264/MPEG-TS-Stroms in `/visual-out` (SFU oder MJPEG-Fallback), Steuerung aus der App und Feature-Sender aus dem Main-Mix (30–60 Hz) bauen.
- [ ] **[A] V4 Feature-Schnittstelle:** ob Songstruktur (`songformer`) und Beat-Grid (`beat-this`) aus ears in `/visual/features` ankommen, ist nicht belegt.
- [ ] **[A] V5 Preload/VRAM bei mehreren Layern messen.**
- [ ] **[B] V6 Offline-Asset-Tagging:** Vision-Modell nur nach Betreiberfreigabe als neue Modell-ID, sonst manuelle Tags.
- [ ] **[B] vis-Effektliste mit dem Betreiber abstimmen.**

### Phase 5 – Produktionstest und Freigabe
- [ ] **[A] Belastungstest** mit parallelen Anfragen, Ausfalltest (GPU fällt aus), Wiederanlauf nach vollständigem Löschen, Kosten des Testzyklus, 30-min-Idle-Löschung live (`scripts/hetzner/check-idle-shutdown.sh`). Erst danach `PRODUCTION_READY`; Schlüsseltausch erst, wenn das System vollständig steht.

## 5. spatialMONK (Club-Setup, virtuelle 32 Kanäle, Binaural)

Produktvertrag und Implementierungsinventar stehen in `SSOT.md`, Kapitel spatialMONK. Bisher ist nur die Grundlage gebaut (Planer, Setup-UI, reine PCM-Messung, Adapter-Vertrag); die Tests dazu sind eingecheckt, ihr Lauf ist nicht belegt.

### 5.1 Meilenstein A – virtuell in der App (zuerst)
- [ ] **[A] Ein Rack, eine Quelle:** altes `SpatialXYRoomController` und `SpatialClubSetup` zu einem Zustand zusammenführen (Rechteck X/Y in m, Lautsprecher, Subs, Quellpositionen, Gerätezuordnung); widersprüchliche 12/16/18/24-Auswahl entfernen. Satelliten exakt 12/16/24/32, Subs getrennt.
- [ ] **[A] Raum-Editor:** X und Y unabhängig (z. B. 4 × 12 m), feste L/R-Anker mit gemessenen Koordinaten (verbrauchen zwei Plätze), Auto-Plan + editierbare Positionen + gesperrte Korrekturen, Reset/Neuberechnung; deterministische Layouts (12 = 3 je Wand; 16 = 3 je Wand + 4 Ecken; 24 = 5 je Wand + Ecken; 32 = 7 je Wand + Ecken); Konflikte und Mindestabstände prüfen, Warnung statt stillem Verschieben.
- [ ] **[A] VISUALISIEREN:** dauerhaftes, verschieb-/größenveränderbares Fenster in der App (Position gemerkt), korrektes Seitenverhältnis (4×12 und 12×4), IDs, L/R, Subs, Hörer, Quellbewegung; bleibt bei Parameteränderungen offen und markiert ungültiges Routing.
- [ ] **[A] Echte Messung:** Post-DSP/Post-Kanalzuordnung-PCM je Satellit (RMS/Peak, LED, Clip, Mute, getrennt, nicht zugeordnet, Latenz/Underrun). Pipeline: Renderer → Post-Router-Messung → begrenzter Ring/MessagePort → 20–30-Hz-Schnappschüsse; Audio-Thread wartet nie auf React. Animation ist kein Nachweis.
- [ ] **[A] Demo-Steuerung:** FRONT/REAR/LEFT/RIGHT, vorn-hinten im Wechsel, Kreis, Diagonale, Quadrat, Acht, alles aus, Einzelkanal-Solo mit sicheren Grenzen; Bewegungen ohne Sprung am Schleifenende, block-genaue Rampen.
- [ ] **[A] Interne `VirtualSpatialOutput`** als Standard: volle 12/16/24/32-PCM-Frames, ohne OS-Gerät, Treiber oder Installation, ohne Einfluss auf Xonar U7; 32-Kanal-Worklet über vorbelegte, begrenzte IPC an den virtuellen Sink.
- [ ] **[A] Panning-Qualität bewerten:** Equal-Power-Interpolation vs. 2D-VBAP vs. DBAP für Publikum außerhalb der Mitte; Bericht je Lautsprecher (ID, X/Y, Azimut, Abstand, Kanal, größte Winkellücke, theoretische Verzögerung), geschätzt vs. gemessen trennen.
- [ ] **[A] Kanalidentität testen:** Kanal 1..32 einzeln, vorn/hinten, alles stumm, 32×32-Identität, Polarität, Panning-Energie, verzögerter Impuls, Clipping – geprüft am echten Post-Routing-PCM; Anzeige ohne falsche LEDs, Aktualisierungsverzug gemessen.
- [ ] **[A] Lebenszyklus:** Prozessende, Neuladen, Absturz, Wiederverbindung, andere Sessions, Xonar U7 gleichzeitig aktiv, Standardausgabe unverändert.
- [ ] **[A] P1:** Messverlauf je Kanal, Diagnose-Export, deterministische Testspuren; Barrierefreiheit (Labels, Tastatur, reduzierte Bewegung, kleine Bildschirme), Aufräumen beim Schließen; vier frei belegbare Effekt-Buttons mit Prompt-Interpretation; vier Nutzer gleichzeitig am selben Layout (Lock, Konflikte, Szenenversion).
- [ ] **[A] Geprüfter Gate-Lauf:** typecheck, Vitest, lint, Build, E2E in sauberer Umgebung; Stereo-/Mono-Parität und spatialBus-Lebenszyklus nach Resets; Hot Path aller Kanäle im echten V2OutputGraph.

### 5.2 Binaural-Monitor (Kopfhörer)
- [ ] **[A] Quellenbewusster Spatial-Bus:** `V2SinkEngine` rendert einen Stereo-Monitor; für 32 Quellen braucht es einen eigenen Zweig vor der Summe mit der vom Nutzer gewählten Quellauswahl.
- [ ] **[A] Binaural-AudioWorklet je Nutzer:** echte 32→2-HRIR-Faltung (heute generische FIR-Kerne in `SpatialProcessor`, `VirtualBinauralRenderer` nur als TS-Primitive), lizenzierter SOFA-Datensatz (Lizenz, Rate, Koordinaten, Interpolation, Normalisierung), ITD/ILD, Kopfdrehung, klickfreie Richtungswechsel, Limiter, eigene Kopfhörerlautstärke; Stereo-Bypass sicher.
- [ ] **[A] Ausgabe an das echte Kopfhörergerät** des Nutzers, eigener Schalter; vier Nutzerströme bleiben getrennt, Main und Visuals unberührt.
- [ ] **[A] Tests:** HRIR-Impulsantwort gegen bekannte Kerne, Richtungen vorn/rechts/hinten/links, keine NaN/Kanalvertauschung/Klicks; 48 kHz, 128–512 Samples, 12–32 Kanäle, vier Nutzer (Underruns, CPU, Latenz); WebAudio-Eingangsgrenzen (32 Eingänge) mit Fähigkeitsprüfung, Ausgangsbegrenzung auf 24 getrennt lösen.
- [ ] **[B] Hörtest** auf Sony WF-1000XM4 (A2DP-Stereo, schwankende Bluetooth-Latenz, keine Kopfverfolgung unter Linux).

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
Teilweise begonnen (SceneV2 in `src/core/spatial/v2/model.ts`, VBAP in `src/core/spatial/v2/objectRenderer.ts`, `scripts/spatial-regression.ts`); die Abnahme je Zeile ist nicht belegt. Test- und Release-Gates dazu in `SSOT.md`, Kapitel spatialMONK.
- [ ] **[A] SP-P0-01** `SpatialPluginAdapter.ts`: Mono-Pan-Mute reparieren. Abnahme: fünf Pan-Positionen ohne Stille.
- [ ] **[A] SP-P0-02** `spatialBus.ts`, `audioEngine.ts`, `V2OutputGraph.ts`: Graph-Routing je Modus inventarisieren, Doppelausgabe ausschließen. Abnahme: ein physischer Producer je Ausgang.
- [ ] **[A] SP-P0-03** `spatialBus.ts`: Splitter/Gain/Merger-Lebenszyklus idempotent. Abnahme: 100 Rebuilds ohne Node-/CPU-Leck.
- [ ] **[A] SP-P0-04** `spatial/node.ts`: kontextgebundenes Worklet-Laden + Retry. Abnahme: zwei Contexts + Fehlerfall grün.
- [ ] **[A] SP-P0-05** `spatial/node.ts`: Auto-Split deaktivieren bis vollständiges Audio-Rewire. Abnahme: kein Quellverlust beim Split.
- [ ] **[A] SP-P0-06** `pluginContract.ts`, `audioEngine.ts`: Kanal-Insert und Spatial-Main-Ausgang als getrennte Fähigkeiten modellieren (deckt sich mit 2.3). Abnahme: Vertrags-/PDC-/Routing-Tests.
- [ ] **[A] SP-P1-01** SceneV2 + Migration + Revision; alte Presets verlustfrei.
- [ ] **[A] SP-P1-02** exakter 2D-VBAP für echte Positionen; 360°-Sweep, Wrap, Energienorm.
- [ ] **[A] SP-P1-03** N-Kanal-Worklet/Matrix mit explizitem Ausgangslayout; 16+2 isolierte Puffer.
- [ ] **[A] SP-P1-04** Geräte-Fähigkeit und Zuordnung in `V2OutputGraph.ts`; Stereo/8/16/24-Kanal-Loopback.
- [ ] **[A] SP-P1-05** LR4-Crossover, zwei getrennte Subs, Mess-IR; Frequenzgang/Phase/Headroom.
- [ ] **[A] SP-P1-06** abtastratenabhängige Render-/Faltungs-PDC (`v2Pdc.ts`); kein Drift.
- [ ] **[A] SP-P1-07** Gerätekanäle und Simulationsstatus korrekt anzeigen; keine falsche Hardware-Aussage.
- [ ] **[A] SP-P1-08** `scripts/spatial-regression.ts` in CI: WAV/FFT/Impuls/Kanal-ID/Automation, deterministische Goldens.
- [ ] **[A] SP-P2-01** SOFA-HRTF + Interpolation + FIR/FFT (deckt sich mit 5.2).
- [ ] **[A] SP-P2-02** DBAP + 2D-HOA für Beds; Lokalisation/Energie gemessen.
- [ ] **[A] SP-P2-03** Vier-Nutzer-Revisions- und Konfliktlogik; 10 000 konkurrierende Änderungen.
- [ ] **[A] SP-P2-04** 4×4-m-Raumprofil und Lautsprecher-Messassistent; reproduzierbares 16-LS-Profil.
- [ ] **[A] SP-P3-01** ADM-BWF/ADM-OSC, Audio-over-IP-Bridge.
- [ ] **[A] SP-P3-02** Text → Bahn als validierte Befehle (Vorschau, Undo, Rechteprüfung).

## 6. Betrieb und Deploy (Hetzner + Vast)

- [ ] **[A/B] Generalprobe Produktionsstart** (Ablauf in `docs/HETZNER_DEPLOY.md`): Image bauen und pushen → Knoten provisionieren (ab hier kostet es) → App deployen und Knoten-`.env` mit Secrets versorgen (`chmod 600`) → SFU + TURN verdrahten (Profil B) → GPU-Rollen auf Vast starten (Abschnitt 4) → Abnahme.
- [ ] **[A] Abnahme nach dem Deploy – Rest:** Generalprobe 2026-12-13 über `production-deploy` (`fleet-up`, 3× cpx32 + cx23, nbg1) grün: HTTPS/ACME, `/api/health` (commit = Branch-HEAD), `/api/online`, `/api/cloud/health` (Supabase service_role + R2 PUT/DELETE ok), `/api/library` (999 Samples, 434 Tracks), Uploads beschreibbar, `/api/metrics`, Impressum/Datenschutz, Stresstest (0 Fehler, Relay 20/20, session-full), SFU-Signalisierung/DTLS/Producer/Consumer. Offen: SFU-RTP-Bytes > 0 vom Runner (aus dem Cloud-Container kein UDP), Browser-Teil (Mixer, Session 1/4, Visuals ≥ 30 fps, Upload überlebt Neustart).
- [ ] **[A] Beenden auf 0 €:** Vast-Rollen `down` mit bestätigten 0 Instanzen, `bash scripts/hetzner/delete-fleet.sh` (Löschen, Stoppen reicht nicht), `python3 scripts/apptest-gate.py --group cost --run`. Snapshots: nur den letzten je Rolle behalten.
- [ ] **[B] `SCRAPE_TOKEN`** in die `.env` von app-1 und edge-1 (Prometheus-App-Job bleibt sonst 401).
- [ ] **[B] Delegation audiomonastry.de prüfen:** Zone ist seit 2026-12-13 im Hetzner-Projekt audioMONASTRY angelegt (Nameserver hydrogen.ns.hetzner.com, oxygen.ns.hetzner.com, helium.ns.hetzner.de), Delegationsstatus damals „unregistered“. Sobald delegiert: nach dem Bring-up `wire-dns.py --apply` (@/www/sfu/master); Caddy holt die Zertifikate per ACME HTTP-01. hallerbans.de-Records und -Worker-Routen in Cloudflare sind gelöscht.
- [ ] **[A] Portal-Worker ohne Route:** seit dem Wechsel auf Hetzner DNS hat `services/portal-worker` keine Cloudflare-Zone mehr (`routes = []`); Login läuft seit 2026-12-13 direkt am App-Server (`server/studioLogin.ts`, `/login`, kurzlebiges signiertes Session-Cookie, nie Master-Token). Offen bleiben Start-Seite (Flotte wecken) und Auto-Abbau per Cron. Entscheiden: Portal auf eigenem Cloudflare-Host wiederbeleben (Origin-DNS-Code auf Hetzner DNS umstellen, Caddyfile.origin → ACME) oder löschen.
- [ ] **[A] Deep-Test-DNS (`scripts/hetzner/deep-test-run.sh` T2) auf Hetzner DNS portieren:** der Subdomain-Pfad mit Scope-Guard lief über das entfernte `cf-dns-ensure.py`; T2 bricht bis dahin fail-closed ab.
- [ ] **[B] Repo-Secrets `SB_URL` und `SB_SERVICE_ROLE`** anlegen, damit der nächtliche RLS-Abgleich wirklich läuft (Nightly reicht sie seit 2026-12-02 durch).
- [ ] **[A] Off-Site-Backup auf dem Knoten nachweisen:** `scripts/r2-backup-run.sh` fährt `r2-backup.mjs` seit 2026-12-13 ohne Host-Node im App-Image (Docker); `backup-run.sh`, `backup.sh`, `backup-supabase.sh` und der Watchdog nutzen ihn. Offen ist nur der echte Lauf auf app-1 (`bash scripts/r2-backup-run.sh --check` → `docker:…`, danach Upload + Restore mit gleichem SHA-256).
- [ ] **[B] TURN über TLS umsetzen:** Sechs-Schritte-Plan steht seit 2026-12-13 in `docs/OPS_RUNBOOK.md` (Restrisiken → „TURN ohne TLS“); der Server akzeptiert `turns:` bereits. Braucht DNS `turn.<domain>`, Zertifikat auf sfu-1 und eine Firewall-Regel (Betreiber).

## 7. Qualitätssicherung und Aufräumen

- [ ] **[A] Toter-Code-Rest (`npm run check:deadcode`):** am 2026-12-13 von 342 Exporten + 173 Typen auf 7 Exporte + 10 Typen abgebaut. Der Rest ist API, die noch angeschlossen werden soll (`AudioDeviceManager` mit Typen, `useSession`, `eqPluginBands`/`EQ_PLUGIN_GAIN_LIMIT_DB` für Paket A in 2.4, `uploadSampleBlobToCloud`, `categoryOf`, `IComputeJob`/`ComputeMode`, `AudioExportFormat`): je anschließen oder löschen.
- [ ] **[A] Duplikate laut deep-audit (`npm run audit:deep:static`, grün):** 50 jscpd-Funde, keiner kritisch; die ungenutzten Variablen sind seit 2026-12-13 weg.
- [ ] **[A] Deep-Test gegen die Hetzner-Instanz** (`docs/DEEP-TEST-PLAN.md`): T0–T5 grün mit Report im Repo, alle nicht-`@ai`-Specs grün, Negativ-Suite belegt „AI strikt aus“ (kein GPU-Traffic), Flotte danach gestoppt, Snapshots intakt.
- [ ] **[A] E2E-Ausbau** (`docs/AUDIO_FLOW_TESTPLAN.md` §7): Audio-Messung per `OfflineAudioContext` statt DOM, weitere Netz-Profile (offline, 1 Mbit/s; Paketverlust kann CDP nicht, braucht netem) – vier WAN-Profile laufen seit 2026-12-13 in `tests/e2e/wan.spec.ts` (`npm run test:e2e:wan`), Geräte-Matrix WebKit/Firefox mit Fake-Media, Unterbrechungen auf realen Geräten als Nachtlauf; zusätzlich einen Zwei-Kontext-Kollaborations-Smoke in Nightly (heute in CI nur `audio-smoke.spec.ts`).

## 8. Handprüfungen (nur mit Menschen oder Hardware möglich)

- [ ] **[B] Echtes Vier-Personen-Live-Szenario** (Audio-Strom, Locks, Wiederverbindung) über WAN; bisher nur lokale Vier-Kontext-Nachweise (R6–R8).
- [ ] **[B] Physische Hardware:** Xonar U7, 2.1-System, MIDI-Controller.
- [ ] **[B] Hörqualität** der V2-Drum-/Synth-Stimmen.
- [ ] **[B] GPU-Live-Kosten und Langzeitverhalten** bei Vollbetrieb.
- [ ] **[B] Cookie-Sicherheit im Portal-Worker – Restbefund F-1:** Attribute (HttpOnly, Secure, SameSite=Lax, Path=/, kein Domain) und Signaturprüfung (jetzt zeitkonstant) sind seit 2026-12-13 in `tests/portalWorkerCookies.test.ts` belegt. Offen: im Standardmodus trägt das Cookie den Master-Token; `STUDIO_SESSION_MODE=session` mit gleichem `SESSION_SECRET` in Worker und app-1 setzen und im Browser prüfen (Achtung: `install-idle-shutdown.sh` kann auf dem App-Knoten ein eigenes `SESSION_SECRET` erzeugen).
- [ ] **[B] Geschmack der Visuals** (Session-Ende-Umfrage).
- [ ] **[B] Physische Monitorlatenz < 20 ms** mit kalibriertem Loopback; PA-Latenz nicht aus RTP/JS-Uhren ableiten.

## 9. Offene Entscheidungen für den Betreiber

1. Guthaben aufladen (Betrag, Zeitpunkt) – Abschnitt 4, Phase 0.
2. Tier-Betrieb (Tier 2 mit Wartezeit) oder alle acht always-on?
3. Hedge-Hosts im Betrieb aktivieren (nach Phase-1-Daten)?
4. Messort: Hetzner-Messserver, GitHub Actions oder beides?
5. Vast-Key: isolierter Lifecycle-Worker statt Key auf dem App-Server?
6. vis: Renderer im Pod oder weiter im Browser (V3)?
7. Vision-Modell für Asset-Tagging als neue Modell-ID freigeben oder manuelle Tags (V6)?
8. Ziel der sechs Deck-Pad-Regler im mixerMONK.
9. EQ: Preset-Frequenzen an die PA schicken oder Presets auf SSOT-Frequenzen festlegen?
10. Maßgebliche Mastering-Kette (Browser-Monitor oder Backend-Main).
11. TypeScript `strict`: Stufenplan ja/nein.
12. Unterstützte Browser festlegen (Chromium/Edge, Firefox, Safari macOS, iPadOS) und was bei fehlenden Funktionen gilt.
13. Time-Stretch-Bibliothek für Key-Lock (z. B. Rubber Band: GPL/kommerziell, SoundTouch: LGPL) – Projekt ist rein privat/nicht-kommerziell (AGENTS.md 1.4); Auswahl nach Qualität.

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

## 13. Automatische Funde (audit:deep)

<!-- audit:deep --update-todo haengt neue Funde unter dieser Zeile an. -->

---

**Quellen dieser Zusammenführung (gelöscht, Historie in git):** `MASTERTODOENDE.json`, `DEPLOY_TODO.md`, `VerkabelungsToDo.md`, `docs/TODO_VERDRAHTUNG.md`, `vasttodo.md`, `visualsUMSETZUNGSPLAN.md`, `podliste.md`, `docs/architecture/spatialMONK_MASTER_TODO_V4.md`, `docs/architecture/spatialMONK_VIRTUAL_BINAURAL_IMPLEMENTATION_PLAN.md`, `docs/architecture/spatialMONK_V2_IMPLEMENTATION_STATUS.md`, `docs/architecture/spatialMONK_LOCAL_INSERT_WIRING_STATUS.md`, `docs/architecture/spatialMONK_32_SOURCE_BINAURAL_BATCH_STATUS.md`, `docs/GOLDEN_MASTER_STARTUP_PLAN.md`, `docs/VAST_EIGHT_ROLE_TEST_PLAN_2026-11-11.md`, `docs/VAST_MIGRATION_STATUS_2026-11-11.md`, `docs/VIS_RENDERER_PLAN.md`, `docs/AI_FLEET_6X48_PLAN.md`, `docs/DEPLOY_FINAL_STATUS.md`, `docs/DEPLOY_STATUS_REPORT.md`, `docs/INTEGRATION_STATUS.md`, `docs/integration/INTEGRATION_PLAN.md`, `docs/R19_BOT_STATUS.md`, `docs/R19_FINAL_STATUS.md`, `docs/R19_PHASE3_STATUS.md`, `.hermes/plans/…-verify-audiomonastry-fleet.md`, offene Punkte aus dem Prüfbericht vom 2026-12-02 und die drei TODO-Kommentare im Code.
